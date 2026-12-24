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
  <section class="flex flex-col gap-2" data-test="telemetry-advisor-rule-dependencies">
    <AdvisorSectionTitle :outdated="outdated">{{
      t(`telemetryAdvisor.rule.dependencies.${kind}`)
    }}</AdvisorSectionTitle>
    <template v-if="affected">
      <OBanner
        variant="warning"
        dense
        inline-actions
        data-test="telemetry-advisor-rule-dependencies-warning"
      >
        {{ t(`telemetryAdvisor.rule.dependenciesWarning.${kind === "rows" ? "rows" : "one"}`) }}
        <template #actions>
          <OButton
            variant="ghost"
            size="sm"
            :icon-right="detailsOpen ? 'expand-less' : 'expand-more'"
            :aria-expanded="detailsOpen"
            data-test="telemetry-advisor-rule-dependencies-details"
            @click="detailsOpen = !detailsOpen"
          >
            {{
              t(
                detailsOpen
                  ? "telemetryAdvisor.rule.hideDetails"
                  : "telemetryAdvisor.rule.showDetails",
              )
            }}
          </OButton>
        </template>
      </OBanner>
      <div
        v-if="detailsOpen"
        class="flex flex-col gap-2"
        data-test="telemetry-advisor-rule-dependencies-details-body"
      >
        <OTable
          v-if="dependencies.objects.length"
          :data="dependencies.objects"
          :columns="columns"
          row-key="object_id"
          :fill-height="false"
          pagination="none"
          :show-global-filter="false"
          data-test="telemetry-advisor-rule-objects"
        >
          <template #cell-kind="{ row }">
            <OTag variant="default-soft">{{ kindLabel(row.object_kind) }}</OTag>
          </template>
          <template #cell-name="{ row }">
            <ONameLinkCell
              :to="objectLocation(row)"
              :data-test="`telemetry-advisor-rule-object-${row.object_id}`"
            >
              {{ row.object_name }}
            </ONameLinkCell>
          </template>
          <template #cell-reason="{ row }">
            {{ t(`telemetryAdvisor.rule.reason.${row.reason}`) }}
          </template>
        </OTable>
        <div v-if="dependencies.queries.length" class="flex flex-col gap-2">
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.rule.queriesAffected") }}</OText>
          <OTable
            :data="dependencies.queries"
            :columns="queryColumns"
            row-key="text"
            :fill-height="false"
            pagination="none"
            :show-global-filter="false"
            data-test="telemetry-advisor-rule-queries"
          >
            <template #cell-text="{ row }">
              <OText variant="mono" truncate>{{ row.text }}</OText>
            </template>
          </OTable>
        </div>
        <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm">
          <li v-for="line in countLines" :key="line">{{ line }}</li>
        </ul>
      </div>
      <ul
        v-if="safetyLines.length"
        class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm"
        data-test="telemetry-advisor-rule-dependencies-safety"
      >
        <li v-for="line in safetyLines" :key="line">{{ line }}</li>
      </ul>
    </template>
    <template v-else>
      <OText variant="body" as="p" data-test="telemetry-advisor-rule-dependencies-none">
        {{ t(`telemetryAdvisor.rule.dependenciesNone.${kind === "rows" ? "rows" : "one"}`) }}
      </OText>
      <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm">
        <li v-for="line in [...countLines, ...safetyLines]" :key="line">{{ line }}</li>
      </ul>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { RouteLocationRaw } from "vue-router";
import OText from "@/lib/core/Typography/OText.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { DependencyView, RuleKind } from "@/services/telemetry_advisor";
import { formatCount } from "@/utils/formatters";
import { isObjectKind } from "./advisorFormat";

const props = defineProps<{
  dependencies: DependencyView;
  kind: RuleKind;
  outdated?: boolean;
}>();

const { t, locale } = useI18nTyped();
const orgId = useOrgId();
type ObjectRow = DependencyView["objects"][number];
type CountKey =
  | "hiddenObjects"
  | "collapsedObjects"
  | "hiddenQueries"
  | "unfilteredQueries"
  | "disjointQueries"
  | "unparsedQueries"
  | "streamQueries"
  | "field.filter"
  | "field.group"
  | "field.select";

const columns = computed<OTableColumnDef<ObjectRow>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 140 },
  { id: "name", header: t("telemetryAdvisor.columns.name"), accessorKey: "object_name", size: 240 },
  { id: "reason", header: t("telemetryAdvisor.rule.howUsed"), size: 220 },
]);

type QueryRow = DependencyView["queries"][number];
const queryColumns = computed<OTableColumnDef<QueryRow>[]>(() => [
  { id: "text", header: t("telemetryAdvisor.rule.queryColumn"), accessorKey: "text", size: 480 },
  {
    id: "runs",
    header: t("telemetryAdvisor.rule.runsColumn"),
    accessorFn: (row) => formatCount(row.queries),
    size: 100,
    meta: { align: "right" },
  },
]);

/** The page of a saved object; a kind without one shows its name only. */
const objectLocation = (row: ObjectRow): RouteLocationRaw | undefined => {
  const org_identifier = orgId.value;
  const { object_id: id, object_name: name, folder_id: folder } = row;
  switch (row.object_kind) {
    case "dashboard":
      return { name: "viewDashboard", query: { org_identifier, dashboard: id, folder } };
    case "alert":
      return { name: "alertDetail", params: { alert_id: id }, query: { org_identifier, folder } };
    case "slo":
      return { name: "sloDetail", params: { slo_id: id }, query: { org_identifier } };
    case "pipeline":
      return { name: "pipelineEditor", query: { org_identifier, id, name } };
    default:
      return undefined;
  }
};

const kindLabel = (kind: string) =>
  isObjectKind(kind) ? t(`telemetryAdvisor.objectKinds.${kind}`) : raw(kind);

const fieldQueries = computed(() =>
  Object.values(props.dependencies.field_queries).reduce((sum, n) => sum + (n ?? 0), 0),
);
const affected = computed(() => {
  const d = props.dependencies;
  return (
    d.objects.length > 0 ||
    d.hidden_objects > 0 ||
    d.collapsed_objects > 0 ||
    d.queries.length > 0 ||
    d.hidden_queries > 0 ||
    d.unfiltered_queries > 0 ||
    d.unparsed_queries > 0 ||
    fieldQueries.value > 0 ||
    d.stream_queries > 0
  );
});

const detailsOpen = ref(false);
watch(
  () => props.dependencies,
  () => {
    detailsOpen.value = false;
  },
);

const countLines = computed(() => {
  const d = props.dependencies;
  const lines: I18nText[] = [
    d.query_texts_missing
      ? t("telemetryAdvisor.rule.checkedObjects")
      : t("telemetryAdvisor.rule.checked", { days: d.window_days }),
  ];
  const plural = (key: CountKey, count: number) => {
    if (count > 0) lines.push(t(`telemetryAdvisor.rule.counts.${key}`, { count }, count));
  };
  plural("hiddenObjects", d.hidden_objects);
  plural("collapsedObjects", d.collapsed_objects);
  plural("hiddenQueries", d.hidden_queries);
  plural("unfilteredQueries", d.unfiltered_queries);
  plural("disjointQueries", d.disjoint_queries);
  plural("unparsedQueries", d.unparsed_queries);
  if (props.kind === "field") {
    for (const role of ["filter", "group", "select"] as const) {
      plural(`field.${role}`, d.field_queries[role] ?? 0);
    }
  }
  if (props.kind === "stream") plural("streamQueries", d.stream_queries);
  return lines;
});

/** Warnings that the check was partial; they stay visible while the details are closed. */
const safetyLines = computed(() => {
  const d = props.dependencies;
  const lines: I18nText[] = [];
  if (d.queries_truncated) lines.push(t("telemetryAdvisor.rule.queriesTruncated"));
  if (d.query_texts_missing) lines.push(t("telemetryAdvisor.rule.queryTextsMissing"));
  if (d.not_checked.length) {
    const list = new Intl.ListFormat(locale.value, { type: "conjunction" }).format(
      d.not_checked.map((kind) => String(kindLabel(kind))),
    );
    lines.push(
      t(`telemetryAdvisor.rule.notChecked.${props.kind === "rows" ? "rows" : "one"}`, {
        list: raw(list),
      }),
    );
  }
  return lines;
});
</script>
