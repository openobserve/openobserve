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
      data-test="telemetry-advisor-overview-table"
      :data="rows"
      :columns="columns"
      row-key="key"
      pagination="client"
      :page-size="20"
      sorting="server"
      :sort-by="sortBy"
      :sort-order="sortOrder"
      :sort-clearable="false"
      :show-global-filter="false"
      persist-columns
      enable-column-resize
      :default-columns="false"
      table-id="telemetry-advisor-overview"
      :loading="findingsQuery.isPending.value"
      :loading-reset-key="kind"
      :error="loadError"
      :row-actions="rowActions"
      expansion="multiple"
      :get-row-expansion-enabled="canExpand"
      @sort-change="onSortChange"
    >
      <template #toolbar>
        <OStatStrip
          v-if="showChips"
          :items="chips"
          :loading="summaryQuery.isPending.value"
          selectable
          :row="false"
          default-key="all"
          :selected-key="kind"
          class="@max-5xl/page:order-none! @max-5xl/page:grow! @max-5xl/page:basis-0!"
          data-test="telemetry-advisor-overview-kind"
          @select="onKind"
        />
        <div class="flex-1 @max-5xl/page:hidden" aria-hidden="true" />
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="updatedAt"
          :loading="findingsQuery.isFetching.value"
          data-test="telemetry-advisor-overview-refresh"
          @click="refresh"
        />
      </template>
      <template #cell-stream="{ row }">
        <span class="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <span class="inline-flex shrink-0">
            <OIcon
              :name="TYPE_ICONS[row.stream_type]"
              size="xs"
              class="text-text-secondary"
              data-test="telemetry-advisor-target-type"
            />
            <OTooltip :content="t(`telemetryAdvisor.tabs.${row.stream_type}`)" />
          </span>
          <ONameLinkCell
            :to="
              streamLocation(
                orgId,
                row.stream_type,
                row.stream_name,
                subTabFor(openKind(row), row.stream_type),
              )
            "
            aria-current="false"
            data-test="telemetry-advisor-target-stream"
          >
            <span class="text-text-body">{{ row.stream_name }}</span>
          </ONameLinkCell>
        </span>
      </template>
      <template #cell-problems="{ row }">
        <span class="flex flex-nowrap items-center gap-1 whitespace-nowrap">
          <OTag
            v-for="chip in row.kinds.slice(0, MAX_CHIPS)"
            :key="chip.kind"
            type="advisorFindingKind"
            :value="chip.kind"
            :label="countLabel(chip)"
          />
          <span v-if="row.kinds.length > MAX_CHIPS" class="inline-flex">
            <OTag
              variant="default-soft"
              :label="t('telemetryAdvisor.overview.more', { count: row.kinds.length - MAX_CHIPS })"
              data-test="telemetry-advisor-overview-more"
            />
            <OTooltip :content="raw(hiddenKinds(row))" />
          </span>
        </span>
      </template>
      <template #cell-evidence="{ row }">
        <span v-if="!evidenceOf(row, t)" class="text-text-muted">{{ raw("—") }}</span>
        <!-- A rich tooltip needs its own trigger: OTruncatedText only takes plain text. -->
        <span
          v-else
          class="flex min-w-0 items-center gap-3"
          data-test="telemetry-advisor-overview-evidence"
        >
          <OTooltip v-if="row.kinds.length > 1" :overflow-only="row.kinds.length <= 2">
            <template #content>
              <ul class="flex flex-col gap-1" data-test="telemetry-advisor-overview-evidence-list">
                <li v-for="(item, i) in row.kinds" :key="item.kind">
                  <span class="font-semibold">{{
                    countLabel(item) ?? t(`telemetryAdvisor.kind.${item.kind}`)
                  }}</span>
                  <span>{{ raw(": " + evidenceParts(row, t)[i]) }}</span>
                </li>
              </ul>
            </template>
          </OTooltip>
          <span
            v-for="item in evidenceItems(row).slice(0, MAX_CHIPS)"
            :key="item.kind"
            class="flex min-w-0 items-center gap-1.5"
            data-test="telemetry-advisor-overview-evidence-part"
          >
            <span
              class="size-1.75 shrink-0 rounded-full"
              :class="KIND_DOT[item.kind] ?? 'bg-badge-default-soft-text'"
              aria-hidden="true"
            />
            <OTruncatedText :tooltip="row.kinds.length < 2 ? undefined : false">{{
              raw(item.text)
            }}</OTruncatedText>
          </span>
          <OTag
            v-if="evidenceItems(row).length > MAX_CHIPS"
            class="shrink-0"
            variant="default-soft"
            :label="
              t('telemetryAdvisor.overview.more', { count: evidenceItems(row).length - MAX_CHIPS })
            "
            data-test="telemetry-advisor-overview-evidence-more"
          />
        </span>
      </template>
      <template #cell-volume="{ row }">
        <span :class="row.volume > 0 ? '' : 'text-text-muted'">
          {{ row.volume > 0 ? formatBytes(row.volume) : raw("—") }}
        </span>
      </template>
      <template #expansion="{ row }">
        <AdvisorOverviewFindings
          :row="row"
          :kind="kind"
          @redact="onRedact"
          @ignore="onIgnore"
          @drop="onDrop"
          @retention="toSettings(row)"
        />
      </template>
      <template #empty>
        <OEmptyState
          v-if="!findingsQuery.isPending.value"
          size="hero"
          illustration="box"
          :title="kind === 'all' ? t('telemetryAdvisor.overview.empty') : undefined"
          :description="kind === 'all' ? t('telemetryAdvisor.overview.emptyHelp') : undefined"
          :filtered="kind !== 'all'"
          @action="onKind('all')"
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
      <template v-if="capped" #footer-note>
        <span data-test="telemetry-advisor-overview-capped">
          {{ t("telemetryAdvisor.overview.capped", { count: shownFindings }) }}
        </span>
      </template>
    </OTable>
    <AdvisorStreamSettingsDrawer
      v-model:open="settingsOpen"
      :stream="settingsTarget.stream_name"
      :stream-type="settingsTarget.stream_type"
      tab="configuration"
    />
    <AdvisorIgnoreDialog v-if="selected" v-model:open="ignoreOpen" :finding="selected" />
    <AdvisorRedactionDialog
      v-if="selected?.kind === 'sensitive_field'"
      v-model:open="redactOpen"
      :finding="selected"
      @saved="markRedactionSet(orgId, $event)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes } from "@/utils/formatters";
import {
  FINDING_KINDS,
  serverMessage,
  type AdvisorStreamType,
  type FindingKind,
  type FindingView,
} from "@/services/telemetry_advisor";
import { advisorAllFindingsQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import AdvisorOverviewFindings from "./AdvisorOverviewFindings.vue";
import AdvisorRedactionDialog from "./AdvisorRedactionDialog.vue";
import { isRedactionSet, markRedactionSet } from "./advisorRedactionMarks";
import { streamLocation, subTabFor, type StreamSubTab } from "./advisorRoute";
import { dropTargetOf, openDrop } from "./advisorRule";
import {
  evidenceOf,
  evidenceParts,
  canExpand,
  groupByStream,
  ofKind,
  sortRows,
  type StreamRow,
} from "./advisorStreamRows";
import { useAdvisorSort } from "./useAdvisorSort";
import { useUpdatedAt } from "./useUpdatedAt";

const MAX_CHIPS = 2;
const TYPE_ICONS = {
  logs: "search",
  metrics: "bar-chart",
  traces: "account-tree",
} as const satisfies Record<AdvisorStreamType, string>;
const COUNT_KEYS = {
  sensitive_field: "telemetryAdvisor.overview.count.sensitive_field",
  unused_field: "telemetryAdvisor.overview.count.unused_field",
  index_remove: "telemetryAdvisor.overview.count.index_remove",
} as const;

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const kind = ref<FindingKind | "all">("all");
const { sortBy, sortOrder, onSortChange } = useAdvisorSort<"stream" | "volume">(
  undefined,
  "volume",
  "desc",
);

const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const findingsQuery = useQuery(() =>
  Object.assign(advisorAllFindingsQuery(orgId.value), { enabled: !!orgId.value }),
);
const updatedAt = useUpdatedAt(findingsQuery.dataUpdatedAt);
const shownFindings = computed(() => findingsQuery.data.value?.items.length ?? 0);
const capped = computed(() => (findingsQuery.data.value?.total ?? 0) > shownFindings.value);
const streams = computed(() => groupByStream(findingsQuery.data.value?.items ?? []));
const rows = computed(() =>
  sortRows(
    kind.value === "all"
      ? streams.value
      : streams.value.filter((r) => r.kinds.some((c) => c.kind === kind.value)),
    sortBy.value,
    sortOrder.value !== "asc",
  ),
);
const loadError = computed(() =>
  findingsQuery.isError.value ? (serverMessage(findingsQuery.error.value) ?? "") : null,
);

const openTotal = computed(() =>
  Object.values(summaryQuery.data.value?.open_by_kind ?? {}).reduce((sum, n) => sum + (n ?? 0), 0),
);
/** A zero from a failed load would read as "nothing found". */
const showChips = computed(
  () =>
    summaryQuery.isPending.value ||
    (!!summaryQuery.data.value && (openTotal.value > 0 || loadError.value === null)),
);

const chips = computed<StatItem[]>(() => {
  const summary = summaryQuery.data.value;
  const counts = summary?.open_by_kind ?? {};
  return [
    {
      key: "all",
      label: t("telemetryAdvisor.overview.all"),
      value: openTotal.value,
      dataTest: "telemetry-advisor-overview-kind-all",
    },
    // The picked kind keeps its chip at zero, or the strip would show All over a filtered list.
    ...FINDING_KINDS.filter((k) => counts[k] || k === kind.value).map((k) => ({
      key: k,
      label: t(`telemetryAdvisor.kind.${k}`),
      value: counts[k] ?? 0,
      description:
        k === "unused_stream" && summary
          ? t(
              "telemetryAdvisor.overview.unusedReason",
              { days: summary.window_days },
              summary.window_days,
            )
          : undefined,
      dataTest: `telemetry-advisor-overview-kind-${k}`,
    })),
  ];
});

const columns = computed<OTableColumnDef<StreamRow>[]>(() => [
  { id: "stream", header: t("telemetryAdvisor.columns.stream"), size: 260, sortable: true },
  { id: "problems", header: t("telemetryAdvisor.columns.problems"), size: 300, hideable: true },
  {
    id: "evidence",
    header: t("telemetryAdvisor.columns.evidence"),
    size: 420,
    minSize: 200,
    hideable: true,
    meta: { autoWidth: true, cellOverflowTooltip: false },
  },
  {
    id: "volume",
    header: t("telemetryAdvisor.columns.estVolume"),
    size: 150,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.estVolumeHelp") },
  },
  { id: "actions", header: t("common.actions"), isAction: true },
]);

const evidenceItems = (row: StreamRow) => {
  const parts = evidenceParts(row, t);
  return row.kinds.map(({ kind: k }, i) => ({ kind: k, text: parts[i] })).filter((p) => p.text);
};
const countLabel = ({ kind: k, count }: StreamRow["kinds"][number]) =>
  count > 1 && k in COUNT_KEYS
    ? t(COUNT_KEYS[k as keyof typeof COUNT_KEYS], { count }, count)
    : undefined;
const hiddenKinds = (row: StreamRow) =>
  row.kinds
    .slice(MAX_CHIPS)
    .map((c) => countLabel(c) ?? t(`telemetryAdvisor.kind.${c.kind}`))
    .join(", ");

const selected = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const redactOpen = ref(false);
const pick = (finding: FindingView, open: typeof redactOpen) => {
  selected.value = finding;
  open.value = true;
};

const sensitiveOf = (row: StreamRow) => ofKind(row, "sensitive_field");
const unusedOf = (row: StreamRow) => ofKind(row, "unused_stream")[0];
const dropsOf = (row: StreamRow) =>
  row.findings.flatMap((f) => {
    const target = dropTargetOf(f);
    return target ? [{ finding: f, target }] : [];
  });
// With a problem filter on, Open goes to that problem's tab, not the stream's first one.
const openKind = (row: StreamRow) =>
  kind.value !== "all" && row.kinds.some((k) => k.kind === kind.value) ? kind.value : row.main.kind;
const toTab = (row: StreamRow, tab: StreamSubTab) =>
  router.push(streamLocation(orgId.value, row.stream_type, row.stream_name, tab));
const openTabs = (row: StreamRow): StreamSubTab[] =>
  kind.value !== "all" && row.kinds.some((k) => k.kind === kind.value)
    ? [subTabFor(kind.value, row.stream_type)]
    : [...new Set(row.kinds.map((k) => subTabFor(k.kind, row.stream_type)))];
// Same colours as the advisorFindingKind tags in badgeGroups.ts.
const KIND_DOT: Partial<Record<FindingKind, string>> = {
  sensitive_field: "bg-badge-error-soft-text",
  unused_stream: "bg-badge-amber-soft-text",
  unused_field: "bg-badge-amber-soft-text",
  index_remove: "bg-badge-blue-soft-text",
  field_count: "bg-badge-blue-soft-text",
  index_add: "bg-badge-teal-soft-text",
  index_add_full_text: "bg-badge-teal-soft-text",
  query_use_str_match: "bg-badge-teal-soft-text",
  query_use_match_all: "bg-badge-teal-soft-text",
};

// Same order as the chips: personal data first, then the unused stream, then unused fields.
const firstFix = (row: StreamRow) => {
  if (sensitiveOf(row).length) return "redact";
  if (unusedOf(row)) return row.stream_type === "metrics" ? "drop" : "retention";
  return dropsOf(row).length ? "drop" : "";
};
const settingsOpen = ref(false);
const settingsTarget = ref<Pick<StreamRow, "stream_type" | "stream_name">>({
  stream_type: "logs",
  stream_name: "",
});
const toSettings = (row: StreamRow) => {
  settingsTarget.value = { stream_type: row.stream_type, stream_name: row.stream_name };
  settingsOpen.value = true;
};
const onRedact = (finding: FindingView) => pick(finding, redactOpen);
const onIgnore = (finding: FindingView) => pick(finding, ignoreOpen);
const onDrop = (finding: FindingView) => {
  const target = dropTargetOf(finding);
  if (target) openDrop(target, null, finding.evidence);
};
const fixInline = (id: string) => (row: StreamRow) => firstFix(row) === id;
const ignoreLabel = (f: FindingView) =>
  raw(
    f.kind === "sensitive_field" || f.kind === "unused_field" || f.kind === "index_remove"
      ? `${t(`telemetryAdvisor.kind.${f.kind}`)} · ${f.field}`
      : t(`telemetryAdvisor.kind.${f.kind}`),
  );

const rowActions = computed<OTableRowAction<StreamRow>[]>(() => [
  {
    id: "redact",
    label: t("regex_patterns.redact"),
    icon: "shield",
    inline: fixInline("redact"),
    items: (row) =>
      sensitiveOf(row).map((f) => ({
        id: f.finding_key,
        label: raw(f.field),
        disabled: isRedactionSet(orgId.value, f)
          ? t("telemetryAdvisor.sensitive.redactionSet")
          : false,
        onSelect: () => pick(f, redactOpen),
      })),
  },
  {
    id: "drop",
    label: t("telemetryAdvisor.actions.drop"),
    icon: "block",
    inline: fixInline("drop"),
    items: (row) =>
      dropsOf(row).map(({ finding, target }) => ({
        id: finding.finding_key,
        label: raw(finding.kind === "unused_stream" ? finding.stream_name : finding.field),
        description: raw(formatBytes(finding.est_bytes_per_day)),
        onSelect: () => openDrop(target, null, finding.evidence),
      })),
  },
  {
    id: "retention",
    label: t("telemetryAdvisor.actions.shortenRetention"),
    icon: "hourglass-empty",
    inline: fixInline("retention"),
    visible: (row) => !!unusedOf(row),
    onSelect: toSettings,
  },
  {
    id: "open",
    label: t("telemetryAdvisor.actions.open"),
    icon: "arrow-forward",
    inline: true,
    // One finding row used to open its own tab; a stream row offers each of those tabs.
    items: (row) =>
      openTabs(row).map((tab) => ({
        id: tab,
        label: t(`telemetryAdvisor.sub.${tab}`),
        onSelect: () => toTab(row, tab),
      })),
  },
  {
    id: "ignore",
    label: t("telemetryAdvisor.actions.ignore"),
    icon: "visibility-off",
    items: (row) =>
      row.findings.map((f) => ({
        id: f.finding_key,
        label: ignoreLabel(f),
        disabled: canPost.value ? false : t("telemetryAdvisor.noPostRight"),
        onSelect: () => pick(f, ignoreOpen),
      })),
  },
]);

const onKind = (value: unknown) => {
  kind.value = (value as FindingKind | "all") || "all";
};
const refresh = () => {
  void findingsQuery.refetch();
  void summaryQuery.refetch();
};
</script>
