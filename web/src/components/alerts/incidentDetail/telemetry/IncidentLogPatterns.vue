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

<!-- The incident's lines grouped by what they have in common. -->
<template>
  <div class="flex min-h-0 flex-1 flex-col" data-test="incident-log-patterns">
    <div
      v-if="loading"
      class="text-text-secondary flex flex-1 items-center justify-center gap-3 py-10 text-sm"
      data-test="incident-log-patterns-loading"
    >
      <OSpinner size="sm" />{{ t("alerts.incidents.v8.telemetry.patternsLoading") }}
    </div>
    <OEmptyState
      v-else-if="refused"
      size="inline"
      preset="no-access"
      class="flex-1"
      data-test="incident-log-patterns-refused"
    />
    <OEmptyState
      v-else-if="error"
      size="inline"
      variant="error"
      class="flex-1"
      :title="t('alerts.incidents.v8.telemetry.patternsFailed')"
      :description="raw(apiErrorText(error))"
      data-test="incident-log-patterns-error"
    >
      <template #actions>
        <OButton
          variant="outline"
          size="sm"
          icon-left="refresh"
          data-test="incident-log-patterns-retry"
          @click="retry"
          >{{ t("common.retry") }}</OButton
        >
      </template>
    </OEmptyState>
    <OEmptyState
      v-else-if="!data?.rows.length"
      size="inline"
      icon="info-outline"
      class="flex-1"
      :title="t('alerts.incidents.v8.telemetry.patternsEmpty')"
      :description="t('alerts.incidents.v8.telemetry.patternsEmptyWhy')"
      data-test="incident-log-patterns-empty"
    />
    <template v-else>
      <div class="min-h-0 flex-1 overflow-auto">
        <OTable
          :data="data.rows"
          :columns="columns"
          :row-key="(row: PatternRow) => row.id"
          :default-columns="false"
          :show-global-filter="false"
          :bordered="false"
          pagination="none"
          sorting="none"
          wrap
          data-test="incident-log-patterns-table"
        >
          <template #cell-pattern="{ row }">
            <span class="font-mono text-xs break-all whitespace-pre-wrap">
              <OTag v-if="several" type="fieldTag" class="me-1.5">{{ raw(row.stream) }}</OTag>
              <template v-for="(token, index) in row.tokens" :key="index"
                ><span v-if="token.kind === 'text'" :class="textClass(row)">{{ token.value }}</span
                ><span
                  v-else
                  class="rounded-default bg-pattern-var-bg text-pattern-var-text px-0.5"
                  >{{ token.mask ?? wildcardLabel(token.value, token.sampleValues) }}</span
                ></template
              >
            </span>
          </template>
          <template #cell-lines="{ row }">
            <span class="tabular-nums">{{ row.lines.toLocaleString() }}</span>
          </template>
          <template #cell-share="{ row }">
            <span class="flex items-center gap-2">
              <OProgressBar :value="row.share" size="xs" class="w-16 shrink-0" aria-hidden="true" />
              <span class="tabular-nums">{{ percent(row.share) }}</span>
            </span>
          </template>
        </OTable>
      </div>
      <p
        class="border-border-subtle text-text-secondary border-t px-3 py-2 text-xs"
        data-test="incident-log-patterns-count"
      >
        {{
          t(
            "alerts.incidents.v8.telemetry.patternsFrom",
            { count: data.rows.length, lines: data.analyzed.toLocaleString() },
            data.rows.length,
          )
        }}
        <template v-if="data.failed.length">{{
          t("alerts.incidents.v8.telemetry.volumeMissing", { streams: data.failed.join(", ") })
        }}</template>
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, toRef } from "vue";
import { wildcardLabel } from "@/composables/useLogs/useTemplateTokenizer";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { severityTextClass } from "@/plugins/logs/patterns/patternUtils";
import { raw, useI18nTyped } from "@/types/i18n";
import { apiErrorText } from "@/utils/oncall";
import { useLogPatterns, type PatternRow } from "./logPatterns";
import type { LogSearch, TimeRange } from "./logSearch";

const props = defineProps<{ org: string; searches: LogSearch[]; range: TimeRange }>();

const { t, locale } = useI18nTyped();

const { data, loading, error, refused, retry } = useLogPatterns({
  org: toRef(props, "org"),
  searches: toRef(props, "searches"),
  range: toRef(props, "range"),
});
const several = computed(() => new Set(props.searches.map((search) => search.stream)).size > 1);

const textClass = (row: PatternRow) =>
  row.severity === "error" || row.severity === "warning" ? severityTextClass(row.severity) : "";
const percent = (share: number) =>
  new Intl.NumberFormat(String(locale.value || "en"), {
    style: "percent",
    maximumFractionDigits: share < 0.1 ? 1 : 0,
  }).format(share);

const columns = computed<OTableColumnDef<PatternRow>[]>(() => [
  {
    id: "pattern",
    header: t("search.patternColumnHeader"),
    accessorFn: (row) => row.tokens.map((token) => token.value).join(""),
    meta: { autoWidth: true, fillRemaining: true },
  },
  {
    id: "lines",
    header: t("rum.stackLines"),
    accessorKey: "lines",
    size: COL.count,
    meta: { align: "right" },
  },
  { id: "share", header: t("search.queryProfile.share"), accessorKey: "share", size: COL.history },
]);
</script>
