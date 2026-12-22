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
  <div data-test="telemetry-advisor-overview-findings-panel">
    <div class="text-text-body">
      <OTable
        :frame="false"
        data-test="telemetry-advisor-overview-findings"
        :data="findings"
        :columns="columns"
        row-key="finding_key"
        pagination="none"
        :default-columns="false"
        :show-global-filter="false"
        :fill-height="false"
        :scroll-label="t('telemetryAdvisor.overview.findings.label', { stream: row.stream_name })"
        :row-actions="rowActions"
      >
        <template #cell-field="{ row: f }">
          <OTruncatedText
            v-if="f.field"
            class="font-mono"
            data-test="telemetry-advisor-overview-finding-field"
            >{{ raw(f.field) }}</OTruncatedText
          >
          <span v-else class="text-text-muted">{{
            t("telemetryAdvisor.overview.findings.wholeStream")
          }}</span>
        </template>
        <template #cell-problem="{ row: f }">{{ t(`telemetryAdvisor.kind.${f.kind}`) }}</template>
        <template #cell-evidence="{ row: f }">
          <span
            v-if="f.kind === 'sensitive_field'"
            class="flex min-w-0 items-center gap-1"
            data-test="telemetry-advisor-overview-finding-evidence"
          >
            <template v-for="(p, i) in partsOf(f)" :key="p.id">
              <span v-if="i > 0" class="shrink-0">·</span>
              <span
                v-if="p.id === 'pattern'"
                class="inline-flex min-w-0"
                data-test="telemetry-advisor-overview-finding-pattern"
              >
                <OTooltip :content="raw(f.pattern_regex ?? '')" />
                <span class="min-w-0 truncate">{{ raw(p.text) }}</span>
              </span>
              <span
                v-else
                class="shrink-0"
                :data-test="p.id === 'hits' ? 'telemetry-advisor-overview-finding-hits' : undefined"
                >{{ raw(p.text) }}</span
              >
            </template>
            <template v-if="!hitOf(f)">
              <span class="shrink-0">·</span>
              <OSkeleton v-if="fieldsQuery.isPending.value" class="h-3 w-24" />
              <span v-else class="text-text-muted">{{ raw("—") }}</span>
            </template>
          </span>
          <OTruncatedText v-else>{{ raw(joined(f)) }}</OTruncatedText>
        </template>
      </OTable>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes } from "@/utils/formatters";
import type { FindingKind, FindingView } from "@/services/telemetry_advisor";
import { advisorFieldsQuery } from "@/services/telemetry_advisor.queries";
import { isRedactionSet } from "./advisorRedactionMarks";
import { dropTargetOf } from "./advisorRule";
import { findingEvidenceParts, hitsOf, ofKind, type StreamRow } from "./advisorStreamRows";

const props = defineProps<{ row: StreamRow; kind?: FindingKind | "all" }>();

// A kind filter narrows the open row to that kind; the stream row keeps every tag.
const findings = computed(() =>
  !props.kind || props.kind === "all"
    ? props.row.findings
    : props.row.findings.filter((f) => f.kind === props.kind),
);
const emit = defineEmits<{
  redact: [finding: FindingView];
  drop: [finding: FindingView];
  retention: [];
  ignore: [finding: FindingView];
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();

// Only mounts on expand, so the sample is asked for just the streams the user opens.
const fieldsQuery = useQuery(() =>
  Object.assign(
    advisorFieldsQuery(orgId.value, props.row.stream_type, props.row.stream_name, {
      flag: "sensitive",
      page_size: 100,
    }),
    { enabled: !!orgId.value && ofKind(props.row, "sensitive_field").length > 0 },
  ),
);
const hitOf = (f: FindingView) =>
  hitsOf(fieldsQuery.data.value?.fields.items.find((x) => x.name === f.field)?.patterns, f);
const reasonOf = (f: FindingView) =>
  f.kind === "unused_stream"
    ? t(
        "telemetryAdvisor.overview.evidence.unusedStream",
        { days: f.window_days ?? 0 },
        f.window_days ?? 0,
      )
    : f.evidence;
const partsOf = (f: FindingView) => {
  const h = hitOf(f);
  const hitsText = h
    ? t("telemetryAdvisor.overview.child.hits", { hits: h.hits, sampled: h.sampled }, h.sampled)
    : undefined;
  return findingEvidenceParts(f, t, formatBytes, hitsText, reasonOf(f));
};
const joined = (f: FindingView) =>
  partsOf(f)
    .map((p) => p.text)
    .join(" · ");

// A step darker than the gray rows, so the inner header reads as a header.
const HEADER = { headerClass: "bg-surface-subtle-hover!" };
const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  {
    id: "field",
    header: t("telemetryAdvisor.columns.field"),
    // Indented to the stream name's icon; the header band itself stays full width.
    size: 204,
    meta: { headerClass: `${HEADER.headerClass} ps-9!`, cellClass: "ps-9!" },
  },
  { id: "problem", header: t("telemetryAdvisor.columns.problem"), size: 140, meta: HEADER },
  {
    id: "evidence",
    header: t("telemetryAdvisor.columns.evidence"),
    size: 600,
    meta: { ...HEADER, autoWidth: true, cellOverflowTooltip: false },
  },
  // The stream row's three action slots, so both Actions columns line up.
  { id: "actions", header: t("common.actions"), isAction: true, size: 130, meta: HEADER },
]);

const rowActions = computed<OTableRowAction<FindingView>[]>(() => [
  // One slot for the fix: a finding has at most one of redact, drop or retention.
  {
    id: "fix",
    label: (f) =>
      f.kind === "sensitive_field"
        ? t("telemetryAdvisor.overview.child.redact")
        : dropTargetOf(f)
          ? t("telemetryAdvisor.actions.drop")
          : t("telemetryAdvisor.actions.shortenRetention"),
    icon: (f) =>
      f.kind === "sensitive_field" ? "shield" : dropTargetOf(f) ? "block" : "hourglass-empty",
    inline: true,
    visible: (f) => f.kind === "sensitive_field" || !!dropTargetOf(f) || f.kind === "unused_stream",
    disabled: (f) =>
      f.kind === "sensitive_field" && isRedactionSet(orgId.value, f)
        ? t("telemetryAdvisor.sensitive.redactionSet")
        : false,
    dataTest: (f) =>
      f.kind === "sensitive_field"
        ? "telemetry-advisor-overview-finding-redact"
        : dropTargetOf(f)
          ? "telemetry-advisor-overview-finding-drop"
          : "telemetry-advisor-overview-finding-retention",
    onSelect: (f) =>
      f.kind === "sensitive_field"
        ? emit("redact", f)
        : dropTargetOf(f)
          ? emit("drop", f)
          : emit("retention"),
  },
  {
    id: "ignore",
    label: t("telemetryAdvisor.overview.child.ignore"),
    icon: "visibility-off",
    inline: true,
    disabled: () => (canPost.value ? false : t("telemetryAdvisor.noPostRight")),
    dataTest: () => "telemetry-advisor-overview-finding-ignore",
    onSelect: (f) => emit("ignore", f),
  },
]);
</script>
