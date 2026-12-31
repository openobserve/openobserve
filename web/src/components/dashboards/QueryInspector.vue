<template>
  <ODialog
    data-test="query-inspector"
    :open="open"
    @update:open="$emit('update:open', $event)"
    :title="t('dashboard.queryInspector.title')"
    :sub-title="t('dashboard.queryInspector.subTitle', { dataTitle, totalQueries })"
    :width="50"
  >
    <!-- search input: sits left of the close button via #header-right -->
    <template #header-right>
      <div class="flex">
        <OSearchInput
          v-model="searchQuery"
          :placeholder="t('dashboard.queryInspector.searchKeywords')"
          data-test="query-inspector-search"
          size="xs"
        />
      </div>
    </template>

    <!-- Body -->
    <div
      v-if="queryData.length === 0"
      class="text-text-muted flex h-64 flex-col items-center justify-center"
    >
      <OIcon class="h-12 w-12" name="info" />
      <p class="mt-2">{{ t("dashboard.queryInspector.noQueries") }}</p>
    </div>

    <div v-else class="space-y-4">
      <div
        v-for="(query, index) in queryData"
        :key="query?.originalQuery + index"
        class="bg-card-glass-bg rounded-default border-card-glass-border overflow-hidden border"
      >
        <!-- Query Header -->
        <div
          class="bg-theme-body-bg-primary border-card-glass-border flex items-start justify-start gap-3 border-b p-2"
        >
          <span
            class="rounded-default text-sm font-bold"
            :data-test="`query-inspector-query-name-${index}`"
          >
            {{ query.tabName || t("dashboard.queryInspector.queryN", { n: index + 1 }) }}
          </span>
          <span
            class="bg-theme-body-bg-primary border-card-glass-border text-text-secondary text-3xs rounded-default border px-2 py-0.5 font-bold"
          >
            {{ getQueryTypeDisplay(query.queryType) }}
          </span>
        </div>

        <!-- Query Content -->
        <div class="space-y-4 p-3">
          <div
            v-if="statsFor(index).length"
            class="text-text-secondary flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
            :data-test="`query-inspector-stats-${index}`"
          >
            <template v-for="(stat, statIndex) in statsFor(index)" :key="stat.key">
              <span v-if="statIndex > 0" class="text-text-muted" aria-hidden="true">{{
                statSeparator
              }}</span>
              <span :data-test="`query-inspector-stat-${stat.key}-${index}`">{{ stat.text }}</span>
            </template>
          </div>
          <OBanner
            v-if="index === 0 && seriesLimit"
            variant="warning"
            icon="stacked-line-chart"
            dense
            :data-test="`query-inspector-notice-series-cap-${index}`"
          >
            {{ seriesLimitBody }}
          </OBanner>
          <OBanner
            v-if="diagnosticsFor(index)?.serverPartial"
            variant="warning"
            icon="sync-problem"
            dense
            preserve-whitespace
            :data-test="`query-inspector-notice-partial-${index}`"
          >
            <div>{{ t("dashboard.panelErrorButtons.partialBody") }}</div>
            <div
              v-for="reason in diagnosticsFor(index)?.partialReasons ?? []"
              :key="reason"
              class="font-mono text-xs"
            >
              {{ reason }}
            </div>
          </OBanner>
          <OBanner
            v-if="diagnosticsFor(index)?.functionErrors?.length"
            variant="error-soft"
            icon="error-outline"
            dense
            preserve-whitespace
            :data-test="`query-inspector-notice-function-error-${index}`"
          >
            <div class="font-semibold">
              {{ t("dashboard.panelErrorButtons.functionErrorTitle") }}
            </div>
            <div
              v-for="message in diagnosticsFor(index)?.functionErrors ?? []"
              :key="message"
              class="font-mono text-xs"
            >
              {{ message }}
            </div>
          </OBanner>
          <!-- Original Query -->
          <div v-if="query.originalQuery">
            <div class="flex items-center justify-between">
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.originalQuery")
              }}</span>
              <OButton
                variant="ghost-primary"
                size="sm"
                @click="copyText(query.originalQuery)"
                icon-left="content-copy"
              >
                {{ t("dashboard.queryInspector.copy") }}
              </OButton>
            </div>
            <div class="group relative mt-1">
              <div
                class="rounded-default bg-theme-body-bg-primary border-card-glass-border inspector-query-editor max-h-40 [scrollbar-width:thin] [scrollbar-color:color-mix(in_srgb,var(--color-grey-500)_20%,transparent)_transparent] overflow-y-auto border p-2 font-mono text-sm break-all whitespace-pre-wrap"
                :data-test="`query-inspector-original-query-${index}`"
                v-html="
                  highlightSearch(
                    colorizedQueries[`${index}-Original Query`] || query.originalQuery,
                    !!colorizedQueries[`${index}-Original Query`],
                  )
                "
              ></div>
            </div>
          </div>

          <!-- Executed Query -->
          <div>
            <div class="flex items-center justify-between">
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.executedQuery")
              }}</span>
              <OButton
                variant="ghost-primary"
                size="sm"
                @click="copyText(query.query)"
                icon-left="content-copy"
              >
                {{ t("dashboard.queryInspector.copy") }}
              </OButton>
            </div>
            <div class="group relative mt-1">
              <div
                class="rounded-default bg-theme-body-bg-primary border-card-glass-border inspector-query-editor max-h-40 [scrollbar-width:thin] [scrollbar-color:color-mix(in_srgb,var(--color-grey-500)_20%,transparent)_transparent] overflow-y-auto border p-2 font-mono text-sm break-all whitespace-pre-wrap"
                :data-test="`query-inspector-executed-query-${index}`"
                v-html="
                  highlightSearch(
                    colorizedQueries[`${index}-Query`] || query.query,
                    !!colorizedQueries[`${index}-Query`],
                  )
                "
              ></div>
            </div>
          </div>

          <!-- Time Metadata -->
          <div class="border-card-glass-border grid grid-cols-2 gap-4 border-t pt-2">
            <div class="space-y-1" :data-test="`dashboard-query-inspector-start-time-${index}`">
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.startTime")
              }}</span>
              <div class="text-text-secondary flex items-center gap-2 text-xs font-medium">
                <OIcon name="login" size="xs" class="text-text-muted" />
                {{ formatTimestamp(query.startTime) }}
              </div>
            </div>
            <div class="space-y-1" :data-test="`dashboard-query-inspector-end-time-${index}`">
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.endTime")
              }}</span>
              <div class="text-text-secondary flex items-center gap-2 text-xs font-medium">
                <OIcon name="logout" size="xs" class="text-text-muted" />
                {{ formatTimestamp(query.endTime) }}
              </div>
            </div>
          </div>

          <!-- Variables List (Row by Row) -->
          <div class="border-card-glass-border space-y-3 border-t">
            <!-- Standard Variables -->
            <div class="pt-2">
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.variables")
              }}</span>
              <div class="mt-1 flex flex-wrap gap-2">
                <template v-if="getVariablesByType(query, 'variable').length">
                  <div
                    v-for="v in getVariablesByType(query, 'variable')"
                    :key="v.name"
                    class="rounded-default border-card-glass-border bg-card-glass-bg flex items-center gap-2 border p-1 text-xs"
                  >
                    <span class="text-text-label font-bold">{{ v.name }}</span>
                    <span class="text-text-muted">:</span>
                    <span class="text-text-secondary italic">{{ v.value }}</span>
                  </div>
                </template>
                <span v-else class="text-text-muted text-xs">-</span>
              </div>
            </div>

            <!-- Fixed Variables -->
            <div>
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.fixedVariables")
              }}</span>
              <div class="mt-1 flex flex-wrap gap-2">
                <template v-if="getVariablesByType(query, 'fixed').length">
                  <div
                    v-for="v in getVariablesByType(query, 'fixed')"
                    :key="v.name"
                    class="rounded-default border-card-glass-border bg-card-glass-bg flex items-center gap-2 border p-1 text-xs"
                  >
                    <span class="text-text-label font-bold">{{ v.name }}</span>
                    <span class="text-text-muted">:</span>
                    <span class="text-text-secondary italic">{{ v.value }}</span>
                  </div>
                </template>
                <span v-else class="text-text-muted text-xs">-</span>
              </div>
            </div>

            <!-- Dynamic Variables -->
            <div>
              <span class="text-text-label text-xs font-bold tracking-wider">{{
                t("dashboard.queryInspector.dynamicVariables")
              }}</span>
              <div class="mt-1 flex flex-wrap gap-2">
                <template v-if="getVariablesByType(query, 'dynamicVariable').length">
                  <div
                    v-for="v in getVariablesByType(query, 'dynamicVariable')"
                    :key="v.name"
                    class="rounded-default border-card-glass-border bg-card-glass-bg flex items-center gap-2 border p-1 text-xs"
                  >
                    <span class="text-text-label font-bold">{{ v.name }}</span>
                    <span class="text-text-muted">{{ v.operator }}</span>
                    <span class="text-text-secondary italic">{{ v.value }}</span>
                  </div>
                </template>
                <span v-else class="text-text-muted text-xs">-</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script lang="ts">
import { computed, defineComponent, ref, watch, type PropType } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/zincutils";
import { useStore } from "vuex";
import { colorizeQuery } from "@/utils/query/colorizeQuery";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import DOMPurify from "dompurify";
import { copyToClipboard } from "@/utils/clipboard";
import {
  addCommasToNumber,
  formatDuration,
  formatLargeNumber,
  formatSizeFromMB,
} from "@/utils/formatters";
import type {
  PanelDiagnostics,
  QueryDiagnostics,
  SeriesLimitInfo,
} from "@/utils/dashboard/panelDiagnostics";
import type { I18nText } from "@/types/i18n";
import { describeSeriesLimit, seriesTotalBoundOf } from "@/utils/dashboard/panelNotices";

interface QueryInspectorQuery {
  originalQuery: string;
  query: string;
  tabName?: string;
  queryType?: string;
  startTime?: number;
  endTime?: number;
  variables?: { type: string; [key: string]: unknown }[];
}

export default defineComponent({
  name: "QueryInspector",
  emits: ["update:open"],
  components: { OBanner, OButton, ODialog, OSearchInput, OIcon },
  props: {
    open: {
      type: Boolean,
      default: false,
    },
    metaData: {
      type: Object as PropType<Record<string, any> | null>,
      required: false,
      default: null,
    },
    data: {
      type: Object,
      required: true,
    },
    /** Server stats and notices per query, index-aligned with `metaData.queries`. */
    diagnostics: {
      type: Object as PropType<PanelDiagnostics | null>,
      required: false,
      default: null,
    },
    seriesLimit: {
      type: Object as PropType<SeriesLimitInfo | null>,
      required: false,
      default: null,
    },
  },
  setup(props: any) {
    const { t } = useI18nTyped();
    const store = useStore();
    const queryData = computed<QueryInspectorQuery[]>(() => props.metaData?.queries || []);
    const searchQuery = ref("");
    const colorizedQueries = ref<Record<string, string>>({});

    const totalQueries = computed(() => queryData.value.length);
    const dataTitle = computed(() => props.data.title);

    const formatTimestamp = (ts: number | undefined) => {
      if (!ts) return "-";
      const formatted = timestampToTimezoneDate(
        ts / 1000,
        store.state.timezone,
        "yyyy-MM-dd HH:mm:ss.SSS",
      );
      return `${ts} (${formatted} ${store.state.timezone})`;
    };

    const getVariablesByType = (query: any, type: string) => {
      return (query.variables || []).filter((v: any) => v.type === type);
    };

    const updateColorizedQueries = async () => {
      const newColorized: Record<string, string> = {};
      for (const [index, query] of queryData.value.entries()) {
        const lang = query.queryType?.toLowerCase() || "sql";

        // Original Query
        if (query.originalQuery) {
          newColorized[`${index}-Original Query`] = await colorizeQuery(query.originalQuery, lang);
        }

        // Executed Query
        if (query.query) {
          newColorized[`${index}-Query`] = await colorizeQuery(query.query, lang);
        }
      }
      colorizedQueries.value = newColorized;
    };

    const escapeHtml = (s: string) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

    const highlightSearch = (html: string | undefined, isColorized: boolean) => {
      if (!html) return "";
      const safeHtml = isColorized ? DOMPurify.sanitize(html) : escapeHtml(html);
      if (!searchQuery.value) return safeHtml;

      try {
        const escapedSearch = searchQuery.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(`(?![^<]*>)(${escapedSearch})`, "gi");

        return safeHtml.replace(regex, (match) => `<mark class="rounded-default">${match}</mark>`);
      } catch (e) {
        return safeHtml;
      }
    };

    const getQueryTypeDisplay = (queryType: string | undefined) => {
      if (!queryType) return raw("SQL");
      const type = queryType.toLowerCase();
      if (type === "sql") return raw("SQL");
      if (type === "promql" || type === "metrics") return raw("PromQL");
      return raw(queryType.toUpperCase());
    };

    const seriesLimitBody = computed(() =>
      props.seriesLimit?.displayCapMessage
        ? raw(props.seriesLimit.displayCapMessage)
        : props.seriesLimit
          ? describeSeriesLimit(props.seriesLimit, seriesTotalBoundOf(props.diagnostics), t).body
          : raw(""),
    );

    const diagnosticsFor = (index: number): QueryDiagnostics | undefined =>
      props.diagnostics?.queries?.[index];

    // A value the server did not report is left out, never shown as zero.
    const statsFor = (index: number): { key: string; text: I18nText }[] => {
      const d = diagnosticsFor(index);
      if (!d) return [];
      const stats: { key: string; text: I18nText }[] = [];
      if (d.took !== undefined) {
        stats.push({
          key: "took",
          text: t("dashboard.queryInspector.statTook", { duration: formatDuration(d.took) }),
        });
      }
      if (d.scanSizeMb !== undefined) {
        stats.push({
          key: "scanned",
          text: t("dashboard.queryInspector.statScanned", { size: formatSizeFromMB(d.scanSizeMb) }),
        });
      }
      if (d.scanRecords !== undefined) {
        stats.push({
          key: "rows-scanned",
          text: t(
            "dashboard.queryInspector.statRowsScanned",
            { count: formatLargeNumber(d.scanRecords) },
            d.scanRecords,
          ),
        });
      }
      if (d.rowsReturned !== undefined) {
        stats.push({
          key: "rows-returned",
          text: t(
            "dashboard.queryInspector.statRowsReturned",
            { count: addCommasToNumber(d.rowsReturned) },
            d.rowsReturned,
          ),
        });
      }
      if (d.seriesReturned !== undefined) {
        stats.push({
          key: "series-returned",
          text: t("dashboard.queryInspector.statSeriesReturned", {
            count: addCommasToNumber(d.seriesReturned),
          }),
        });
      }
      if (d.cacheRatio) {
        stats.push({
          key: "cache",
          text: t("dashboard.queryInspector.statFromCache", { percent: d.cacheRatio }),
        });
      }
      return stats;
    };

    const copyText = (text: string | undefined) => {
      if (!text) return;
      copyToClipboard(text, t);
    };

    watch(() => props.metaData, updateColorizedQueries, {
      deep: true,
      immediate: true,
    });

    return {
      t,
      store,
      queryData,
      totalQueries,
      dataTitle,
      searchQuery,
      colorizedQueries,
      formatTimestamp,
      getVariablesByType,
      getQueryTypeDisplay,
      highlightSearch,
      copyText,
      diagnosticsFor,
      statsFor,
      seriesLimitBody,
      statSeparator: raw("·"),
    };
  },
});
</script>

<style scoped>
/* keep(scrollbar): custom webkit scrollbar for the query preview, plus :deep
   override for the highlight <mark> injected via v-html. */
.inspector-query-editor::-webkit-scrollbar {
  width: 0.375rem;
  height: 0.375rem;
}

.inspector-query-editor::-webkit-scrollbar-track {
  background: transparent;
}

.inspector-query-editor::-webkit-scrollbar-thumb {
  background: var(--color-border-default);
  border-radius: 0.625rem;
}

.inspector-query-editor::-webkit-scrollbar-thumb:hover {
  background: var(--color-border-strong);
}

.inspector-query-editor :deep(mark) {
  all: unset;
  background-color: var(--color-table-highlight-bg);
  color: var(--color-table-highlight-text);
  border-radius: 0.125rem;
  padding: 0;
}
</style>
