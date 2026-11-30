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
  <div class="index-menu bg-surface-panel! flex w-full flex-col py-1.5!">
    <!-- Stream selector sits on the same page-edge rail inset as the field list below it. -->
    <div class="px-page-edge flex items-center gap-1.5">
      <OSelect
        class="min-w-0 flex-1"
        :aria-label="t('search.selectStream')"
        data-test="log-search-index-list-select-stream"
        :model-value="searchObj.data.stream.selectedStream?.value ?? null"
        :label="
          searchObj.loadingStream || searchObj.data.stream.selectedStream?.label
            ? raw('')
            : t('search.selectIndex')
        "
        :options="streamOptions"
        data-cy="index-dropdown"
        @search="onStreamSearch"
        @update:model-value="onStreamChange"
      >
        <template #empty>
          <div class="p-2">{{ t("search.noResult") }}</div>
        </template>
      </OSelect>
      <OTag
        v-if="assistantSet.has('stream')"
        variant="primary-soft"
        size="sm"
        :icon="assistantGlyph.assistant"
        :label="t('traces.assistantSet.label')"
        role="note"
        :aria-label="
          t('traces.assistantSet.name', { field: t('traces.assistantSet.field.stream') })
        "
        class="shrink-0"
        data-test="traces-assistant-set-stream"
      />
    </div>
    <div
      class="index-table h-[calc(100%-2rem)]! w-full"
      data-test="log-search-index-list-fields-table"
    >
      <GroupedFieldList
        ref="fieldListRef"
        :fields="normalizedFieldList"
        :search="searchObj.data.stream.filterField"
        :loading="
          searchObj.loadingStream ||
          (searchObj.meta.loadingFields && !searchObj.data.stream.selectedStreamFields.length)
        "
        :theme="store.state.theme"
        :show-pagination="true"
        :page-size="pagination.rowsPerPage"
        :current-page="pagination.page"
        @update:search="searchObj.data.stream.filterField = $event"
        @update:current-page="setPage($event)"
      >
        <template v-if="searchObj.meta.sqlMode && storesExtraFieldsInAll" #before-list>
          <p
            class="px-page-edge text-text-secondary m-0 py-1 text-xs"
            data-test="traces-sql-all-fields-note"
          >
            {{
              t("traces.sqlMode.allFieldsNote", {
                column: store.state.zoConfig?.all_fields_name || "_all",
              })
            }}
          </p>
        </template>
        <template #field-row="{ row }">
          <FieldRow
            :field="row"
            :selected-fields="searchObj.data.stream.selectedFields"
            :timestamp-column="store.state.zoConfig.timestamp_column"
            :theme="store.state.theme"
            :show-quick-mode="false"
            :show-visibility-toggle="row.enableVisibility"
            :show-group-by="groupByOffered(row)"
            :show-filter-icon="!searchObj.meta.sqlMode"
            :grouped="groupByOffered(row) && searchObj.meta.groupBy === row.name"
            @add-to-filter="addToFilter(`${row.name}=''`)"
            @toggle-field="toggleField"
            @group-by="groupByField"
          >
            <template #expansion="{ field }">
              <FieldExpansion
                :ref="(el: any) => setFieldExpansionRef(field.name, el)"
                :field="field"
                :field-values="fieldValues[field.name]"
                :active-include-values="activeIncludeFieldValues?.[field.name] ?? []"
                :active-exclude-values="activeExcludeFieldValues?.[field.name] ?? []"
                :expanded="expandedFields?.[field.name] ?? false"
                :selected-fields="searchObj.data.stream.selectedFields"
                :theme="store.state.theme"
                :show-visibility-toggle="row.enableVisibility"
                :show-filter-icon="!searchObj.meta.sqlMode"
                :show-quick-mode="false"
                :show-group-by="groupByOffered(field)"
                :grouped="groupByOffered(field) && searchObj.meta.groupBy === field.name"
                :default-values-count="defaultValuesCount"
                :value-mapper="getValueMapper(field.name)"
                @add-to-filter="(val: string) => addSearchTerm(val)"
                @toggle-field="toggleField"
                @add-search-term="handleAddSearchTerm"
                @add-multiple-search-terms="handleAddMultipleSearchTerms"
                @remove-field-filter="
                  (fieldName: string) => (searchObj.data.stream.removeFilterField = fieldName)
                "
                @search-field-values="handleSearchFieldValues"
                @load-more-values="handleLoadMoreValues"
                @before-show="openFilterCreator"
                @before-hide="cancelFilterCreator"
                @group-by="groupByField"
              >
                <template v-if="field.name !== 'duration'" #caption>
                  <div
                    class="text-text-secondary py-1 text-xs"
                    data-test="traces-field-values-count-caption"
                  >
                    {{ t("traces.results.fieldValueCountsCaption") }}
                  </div>
                </template>
                <template v-if="field.name === 'duration'" #body>
                  <div v-if="durationPercentilesLoading" class="flex justify-center py-2">
                    <OSpinner size="xs" />
                  </div>
                  <template v-else-if="hasDurationPercentiles">
                    <div
                      v-for="p in durationPercentileRows"
                      :key="p.key"
                      class="flex items-center justify-between py-[0.15rem] ps-2"
                    >
                      <span class="w-8 shrink-0 text-xs">{{ p.label }}</span>
                      <span class="flex-1 pe-1 text-right text-xs">
                        {{ formatPercentile(durationPercentiles[p.key]) }}
                      </span>
                      <!-- Filters use the raw microseconds: a bound cut to the label's two decimals drops the slowest span. -->
                      <div class="flex w-12">
                        <OButton
                          v-if="p.key !== 'max'"
                          variant="ghost"
                          size="icon-xs-circle"
                          :disabled="searchObj.meta.sqlMode"
                          :title="
                            searchObj.meta.sqlMode
                              ? t('traces.sqlMode.putConditionInWhere')
                              : t('common.durationGte', {
                                  value: formatPercentile(durationPercentiles[p.key]),
                                })
                          "
                          @click.stop="addSearchTerm(`duration>=${durationPercentiles[p.key]}`)"
                          class="o2-custom-button-hover border-card-glass-border! ms-1! border!"
                        >
                          <OIcon name="arrow-forward-ios" size="sm" class="h-2! w-2!" />
                        </OButton>
                        <OButton
                          variant="ghost"
                          size="icon-xs-circle"
                          :disabled="searchObj.meta.sqlMode"
                          :title="
                            searchObj.meta.sqlMode
                              ? t('traces.sqlMode.putConditionInWhere')
                              : t('common.durationLte', {
                                  value: formatPercentile(durationPercentiles[p.key]),
                                })
                          "
                          @click.stop="addSearchTerm(`duration<=${durationPercentiles[p.key]}`)"
                          class="o2-custom-button-hover border-card-glass-border! ms-auto! me-2.5! border!"
                        >
                          <OIcon name="arrow-back-ios" size="sm" class="h-2! w-2!" />
                        </OButton>
                      </div>
                    </div>
                  </template>
                  <div v-else class="py-1 ps-3 text-sm font-medium">
                    {{ durationPercentileErrMsg || t("traces.indexList.noValuesFound") }}
                  </div>
                </template>
              </FieldExpansion>
            </template>
          </FieldRow>
        </template>

        <template #after-list="bottomProps">
          <GroupedFieldListPagination
            data-test-prefix="traces-page"
            :current-page="bottomProps.currentPage"
            :pages-number="bottomProps.totalPages"
            :is-first-page="bottomProps.isFirstPage"
            :is-last-page="bottomProps.isLastPage"
            :total-fields-count="totalFieldsCount"
            @first-page="bottomProps.firstPage()"
            @last-page="bottomProps.lastPage()"
            @set-page="setPage"
            @reset-fields="resetSelectedFields"
          />
        </template>

        <template #loading>
          <div
            class="px-page-edge flex w-full flex-col gap-3 pt-3"
            aria-busy="true"
            data-test="traces-field-list-skeleton"
          >
            <span class="sr-only">{{ t("common.loading") }}</span>
            <OSkeleton
              v-for="(width, index) in RAIL_SKELETON_WIDTHS"
              :key="index"
              type="text"
              animation="none"
              :class="width"
              aria-hidden="true"
            />
          </div>
        </template>
      </GroupedFieldList>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent, ref, computed, watch, defineAsyncComponent, type PropType } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import useTraces, { DEFAULT_TRACE_COLUMNS } from "@/composables/useTraces";
import {
  getImageURL,
  b64EncodeUnicode,
  b64DecodeUnicode,
  formatTimeWithSuffix,
} from "../../utils/zincutils";
import FieldRow from "@/components/common/FieldRow.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { AssistantSetField } from "@/composables/assistant/pure";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import useFieldValuesStream from "@/composables/useFieldValuesStream";
import useDurationPercentiles from "@/composables/useDurationPercentiles";
import { SPAN_KIND_LABEL_TO_KEY, SPAN_KIND_MAP } from "@/utils/traces/constants";
import { resolveTracesFilter } from "@/utils/traces/resolveTracesFilter";
import { activeScopePredicate, withScope } from "@/utils/traces/tracesScope";
import { analyzeTracesSql, fieldValuesSource } from "@/utils/traces/tracesSql";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { escapeSingleQuotes } from "@/utils/queryUtils";
import { removeConditions } from "@/utils/query/sqlFilterBuilder";

const RAIL_SKELETON_WIDTHS = [
  "w-16",
  "w-24",
  "w-28",
  "w-20",
  "w-14",
  "w-32",
  "w-24",
  "w-28",
  "w-20",
  "w-24",
];

export default defineComponent({
  name: "ComponentSearchIndexSelect",
  components: {
    OSkeleton,
    FieldRow,
    OButton,
    OSelect,
    OTag,
    OSpinner,
    OIcon,
    GroupedFieldList: defineAsyncComponent(
      () => import("@/components/common/GroupedFieldList.vue"),
    ),
    GroupedFieldListPagination: defineAsyncComponent(
      () => import("@/components/common/FieldListPagination.vue"),
    ),
    FieldExpansion: defineAsyncComponent(() => import("@/components/common/FieldExpansion.vue")),
  },
  emits: ["update:changeStream", "update:selectedFields", "assistant-set-cleared", "group-by"],
  props: {
    fieldList: {
      type: Array,
      default: () => [],
    },
    activeIncludeFieldValues: {
      type: Object as () => Record<string, string[]>,
      default: () => ({}),
    },
    activeExcludeFieldValues: {
      type: Object as () => Record<string, string[]>,
      default: () => ({}),
    },
    /** Filters the assistant set when it opened the page; the stream shows a label until the user changes it. */
    assistantSet: {
      type: Object as PropType<Set<AssistantSetField>>,
      default: () => new Set(),
    },
    /** The stream has a user-defined schema, so fields outside it are packed into the _all column. */
    storesExtraFieldsInAll: {
      type: Boolean,
      default: false,
    },
  },
  setup(props, { emit }) {
    const store = useStore();
    const router = useRouter();
    const { t } = useI18nTyped();
    const { searchObj, tracesParser } = useTraces();
    const streamOptions: any = ref(searchObj.data.stream.streamLists);
    // The rail is no longer remounted per load, so a refreshed list reaches the picker here.
    watch(
      () => searchObj.data.stream.streamLists,
      (list) => {
        streamOptions.value = list;
      },
    );

    const pagination = ref({
      page: 1,
      rowsPerPage: 25,
    });

    const fieldListRef = ref<HTMLElement | null>(null);

    const duration = ref({
      slider: {
        min: 0,
        max: 0,
      },
      input: {
        min: 0,
        max: 100000,
      },
    });

    const showFtsFieldValues = computed(() => store.state.zoConfig?.show_fts_field_values ?? false);

    const fnMarkerLabel = computed(() => {
      const markers = [];
      const diffDuration = duration.value.slider.max - duration.value.slider.min;
      const step = diffDuration / 4;
      for (let i = 0; i < 5; i++) {
        markers.push({
          label: `${Math.round(duration.value.slider.min + step * i)}ms`,
          value: duration.value.slider.min + step * i,
        });
      }
      return markers;
    });

    const filterStreamFn = (val: string, update: any) => {
      update(() => {
        streamOptions.value = searchObj.data.stream.streamLists;
        const needle = val.toLowerCase();
        streamOptions.value = streamOptions.value.filter(
          (v: any) => v.label.toLowerCase().indexOf(needle) > -1,
        );
      });
    };

    const addToFilter = (field: any) => {
      searchObj.data.stream.addToFilter = field;
    };

    const addSearchTerm = (term: string) => {
      // searchObj.meta.showDetailTab = false;
      searchObj.data.stream.addToFilter = term;
    };

    const onStreamSearch = (val: string) => {
      streamOptions.value = searchObj.data.stream.streamLists;
      if (!val) return;
      const needle = val.toLowerCase();
      streamOptions.value = streamOptions.value.filter(
        (v: any) => v.label.toLowerCase().indexOf(needle) > -1,
      );
    };

    const onStreamChange = (selectedValue: SelectModelValue) => {
      const streamValue = typeof selectedValue === "string" ? selectedValue : null;
      const matched = streamValue
        ? searchObj.data.stream.streamLists.find((s: any) => s.value === streamValue)
        : undefined;
      // No match clears to the empty-stream sentinel (the codebase's "cleared"
      // convention everywhere else — resetSearchObj, SearchBar, Index).
      searchObj.data.stream.selectedStream = matched ?? {
        label: raw(""),
        value: "",
      };
      searchObj.data.query = "";
      searchObj.data.editorValue = "";
      searchObj.data.resultGrid.currentPage = 0;
      if (props.assistantSet.has("stream")) emit("assistant-set-cleared", "stream");
      emit("update:changeStream");
    };

    // Column ID "status" maps to stream field "span_status" — the only mismatch.
    const TRACES_LOCKED_FIELD_NAMES = new Set(
      [...DEFAULT_TRACE_COLUMNS.traces].map((id) => (id === "status" ? "span_status" : id)),
    );

    const normalizedFieldList = computed(() =>
      (props.fieldList as any[]).map((f: any) => ({
        ...f,
        isGroup: !!f.label,
        groupName: f.label ? f.name : f.group || f.name,
        stream: f.group || f.name,
        isSchemaField: f.label === true ? false : true,
        enableVisibility: f.label === true ? false : !TRACES_LOCKED_FIELD_NAMES.has(f.name),
      })),
    );

    // Group by runs on the filter's span list only, and a header row or the timestamp names no group.
    const groupByOffered = (field: any) =>
      searchObj.meta.searchMode === "spans" &&
      !searchObj.meta.sqlMode &&
      !field.isGroup &&
      field.name !== store.state.zoConfig.timestamp_column;

    // Re-picking the grouped field would re-run the same query for the same groups.
    const groupByField = (name: string) => {
      if (name !== searchObj.meta.groupBy) emit("group-by", name);
    };

    const totalFieldsCount = computed(
      () => normalizedFieldList.value.filter((f: any) => !f.isGroup).length,
    );

    const setPage = (page: number) => {
      pagination.value = { ...pagination.value, page };
    };

    const resetSelectedFields = () => {
      searchObj.data.stream.selectedFields = [];
      emit("update:selectedFields", null);
    };

    // Reset to page 1 whenever the field search term changes
    watch(
      () => searchObj.data.stream.filterField,
      () => {
        pagination.value = { ...pagination.value, page: 1 };
      },
    );

    const isFieldEditable = (fieldName: string): boolean =>
      searchObj.meta.searchMode === "traces" && !TRACES_LOCKED_FIELD_NAMES.has(fieldName);

    const toggleField = async (field: any) => {
      emit("update:selectedFields", field);
    };

    // -----------------------------------------------------------------------
    // Field value fetching (moved from BasicValuesFilter)
    // -----------------------------------------------------------------------

    const { fieldValues, fetchFieldValues, cancelFieldStream, resetFieldValues } =
      useFieldValuesStream(t);

    const {
      percentiles: durationPercentiles,
      isLoading: durationPercentilesLoading,
      fetchPercentiles,
      cancelFetch: cancelPercentileFetch,
      errMsg: durationPercentileErrMsg,
    } = useDurationPercentiles(t);

    const PERCENTILE_LABELS = [
      { key: "p25", label: raw("P25") },
      { key: "p50", label: raw("P50") },
      { key: "p75", label: raw("P75") },
      { key: "p95", label: raw("P95") },
      { key: "p99", label: raw("P99") },
      { key: "max", label: t("traces.max") },
    ] as const;

    // A percentile the server left out has no bound to filter on, so it gets no row.
    const durationPercentileRows = computed(() =>
      PERCENTILE_LABELS.filter((p) => durationPercentiles.value[p.key] !== null),
    );
    const hasDurationPercentiles = computed(() => durationPercentileRows.value.length > 0);

    const formatPercentile = (value: number | null) =>
      value === null ? "" : formatTimeWithSuffix(value);

    const expandedFields = ref<Record<string, boolean>>({});
    const fieldValuesCurrentFrom = ref<Record<string, number>>({});
    const fieldValuesCurrentKeyword = ref<Record<string, string>>({});

    logsUtils();

    const removeFieldFromWhereStr = (
      whereClause: string,
      fieldName: string,
      typedSql = false,
    ): string => {
      const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Typed SQL may qualify a column with its FROM alias, as d.status or "d"."status".
      const qualifier = typedSql ? `(?:(?:"[^"]+"|\\w+)\\.)?` : "";
      // In typed SQL, IN and IS cover the conditions a sidebar tick writes.
      const operator = typedSql
        ? `\\s*(?:[=!<>]|(?:not\\s+)?in\\b|is\\b)`
        : `\\s*(?:[=!<>]|is\\s+(?:not\\s+)?null\\b)`;
      const fieldPattern = new RegExp(`^${qualifier}"?${escaped}"?${operator}`, "i");
      return removeConditions(whereClause, (condition) => fieldPattern.test(condition));
    };

    const buildFieldValuesSql = (fieldName: string): string => {
      const streamName = searchObj.data.stream.selectedStream.value;
      // Typed SQL may alias its stream; a JOIN's names may belong to either side, and the values API drops a WITH query's WHERE, so both read the stream.
      const analyzed = searchObj.meta.sqlMode
        ? analyzeTracesSql(searchObj.data.editorValue ?? "", tracesParser.value)
        : null;
      const typedInfo = analyzed?.join || analyzed?.withClause ? null : analyzed;
      const typed = typedInfo ? fieldValuesSource(typedInfo) : null;
      // The whole editor value is the where clause — never split it on "|", the
      // split is quote-unaware and would truncate match_all('text | error').
      const whereClause = typed
        ? typed.where
        : analyzed
          ? ""
          : resolveTracesFilter(searchObj.data.editorValue, tracesParser.value, streamName);

      let sql = `SELECT * FROM ${typed?.from || `"${streamName}"`}`;

      // Added last, so neither the field's removal nor the span_kind rewrite touches it.
      const filteredWhere = withScope(
        whereClause !== "" ? removeFieldFromWhereStr(whereClause, fieldName, !!typed) : "",
        activeScopePredicate(searchObj),
      );
      if (filteredWhere.trim() !== "") {
        sql += ` WHERE ${filteredWhere}`;
      }

      return b64EncodeUnicode(sql) || "";
    };

    const defaultValuesCount = computed(() => store.state.zoConfig?.query_values_default_num || 10);

    const fetchFieldValuesData = (fieldName: string, from: number = 0, keyword: string = "") => {
      const fetchPayload: any = {
        fields: [fieldName],
        size: from + defaultValuesCount.value,
        from,
        no_count: false,
        start_time: searchObj.data.datetime.startTime,
        end_time: searchObj.data.datetime.endTime,
        stream_name: searchObj.data.stream.selectedStream.value,
        stream_type: "traces",
        sql: buildFieldValuesSql(fieldName),
        timeout: 30000,
        use_cache: (globalThis as any).use_cache ?? true,
      };

      if (keyword) {
        fetchPayload.keyword = keyword;
      }

      fetchFieldValues(fetchPayload);
    };

    const openFilterCreator = (event: any, field: any) => {
      if (field.ftsKey && !showFtsFieldValues.value) {
        event.stopPropagation();
        event.preventDefault();
        return;
      }

      expandedFields.value[field.name] = true;
      loadFieldValues(field.name);
    };

    const loadFieldValues = (fieldName: string) => {
      if (fieldName === "duration") {
        // buildFieldValuesSql emits valid base64, so the decode never hits its catch (undefined) path.
        const decodedSql = b64DecodeUnicode(buildFieldValuesSql(fieldName))!;
        const whereMatch = decodedSql.match(/\bWHERE\b\s+([\s\S]+)$/i);
        fetchPercentiles({
          streamName: searchObj.data.stream.selectedStream.value,
          startTime: searchObj.data.datetime.startTime,
          endTime: searchObj.data.datetime.endTime,
          whereClause: whereMatch ? whereMatch[1].trim() : "",
        });
        return;
      }

      fieldValuesCurrentFrom.value[fieldName] = 0;
      fieldValuesCurrentKeyword.value[fieldName] = "";
      cancelFieldStream(fieldName);
      resetFieldValues(fieldName, true);
      fetchFieldValuesData(fieldName, 0, "");
    };

    const fieldExpansions = new Map<string, { reset: () => void }>();
    const setFieldExpansionRef = (fieldName: string, el: any) => {
      if (el) fieldExpansions.set(fieldName, el);
      else fieldExpansions.delete(fieldName);
    };

    // Open rows are keyed by field name, so they survive a stream switch and never re-fire before-show.
    const refreshOpenFieldValues = () => {
      if (!searchObj.data.stream.selectedStream?.value) return;
      const streamFields = new Set(
        (searchObj.data.stream.selectedStreamFields ?? []).map((f: any) => f.name),
      );
      Object.keys(expandedFields.value)
        .filter((name) => expandedFields.value[name])
        .forEach((name) => {
          if (!streamFields.has(name)) {
            cancelFilterCreator({ name });
            return;
          }
          fieldExpansions.get(name)?.reset();
          loadFieldValues(name);
        });
    };

    const handleSearchFieldValues = (fieldName: string, term: string) => {
      fieldValuesCurrentKeyword.value[fieldName] = term;
      fieldValuesCurrentFrom.value[fieldName] = 0;
      cancelFieldStream(fieldName);
      resetFieldValues(fieldName, true);
      fetchFieldValuesData(fieldName, 0, term);
    };

    const handleLoadMoreValues = (fieldName: string) => {
      const prevFrom = fieldValuesCurrentFrom.value[fieldName] ?? 0;
      const newFrom = prevFrom + defaultValuesCount.value;
      fieldValuesCurrentFrom.value[fieldName] = newFrom;
      fetchFieldValuesData(fieldName, newFrom, fieldValuesCurrentKeyword.value[fieldName] ?? "");
    };

    const handleAddSearchTerm = (fieldName: string, label: string, action: string) => {
      // Typed SQL is sent as written, so it needs the stored span_kind value, not the label.
      const value =
        searchObj.meta.sqlMode && fieldName === "span_kind"
          ? (SPAN_KIND_LABEL_TO_KEY[label.toLowerCase()] ?? label)
          : label;
      if (action === "include") {
        addSearchTerm(
          fieldName === "duration"
            ? `${fieldName}>=${value}`
            : `${fieldName}='${escapeSingleQuotes(value)}'`,
        );
      } else {
        addSearchTerm(
          fieldName === "duration"
            ? `${fieldName}<=${value}`
            : `${fieldName}!='${escapeSingleQuotes(value)}'`,
        );
      }
    };

    const handleAddMultipleSearchTerms = (fieldName: string, values: string[], action: string) => {
      if (searchObj.meta.sqlMode) {
        searchObj.data.stream.sqlFieldFilter = {
          field: fieldName,
          values: [...values],
          exclude: action !== "include",
        };
        return;
      }
      const joinOp = action === "include" ? " or " : " and ";
      // useFieldValuesStream keys the row of missing values "null".
      const condition = (v: string) => {
        if (v === "null") return `${fieldName} ${action === "include" ? "is" : "is not"} null`;
        return `${fieldName}${action === "include" ? "=" : "!="}'${escapeSingleQuotes(v)}'`;
      };
      const expressions = values.map(condition);
      const combined = expressions.length > 1 ? `(${expressions.join(joinOp)})` : expressions[0];
      addSearchTerm(combined);
    };

    const cancelFilterCreator = (field: any) => {
      expandedFields.value[field.name] = false;
      if (field.name === "duration") {
        cancelPercentileFetch();
        return;
      }
      cancelFieldStream(field.name);
      resetFieldValues(field.name);
      delete fieldValuesCurrentFrom.value[field.name];
      delete fieldValuesCurrentKeyword.value[field.name];
    };

    // -----------------------------------------------------------------------
    // span_kind value mapper for common FieldExpansion
    // -----------------------------------------------------------------------

    const spanKindValueMapper = (values: { key: string; count: number }[]) =>
      values.map((v) => ({
        ...v,
        key:
          v.key === null || v.key === undefined || v.key === ""
            ? "Unspecified"
            : (SPAN_KIND_MAP[v.key] ?? v.key),
      }));

    const getValueMapper = (fieldName: string) =>
      fieldName === "span_kind" ? spanKindValueMapper : undefined;

    return {
      raw,
      t,
      store,
      router,
      searchObj,
      streamOptions,
      RAIL_SKELETON_WIDTHS,
      addToFilter,
      getImageURL,
      filterStreamFn,
      onStreamSearch,
      addSearchTerm,
      fnMarkerLabel,
      duration,
      onStreamChange,
      assistantGlyph,
      showFtsFieldValues,
      normalizedFieldList,
      isFieldEditable,
      toggleField,
      TRACES_LOCKED_FIELD_NAMES,
      pagination,
      fieldListRef,
      totalFieldsCount,
      groupByOffered,
      groupByField,
      setPage,
      resetSelectedFields,
      // Field value fetching
      fieldValues,
      defaultValuesCount,
      expandedFields,
      openFilterCreator,
      handleSearchFieldValues,
      handleLoadMoreValues,
      handleAddSearchTerm,
      handleAddMultipleSearchTerms,
      cancelFilterCreator,
      setFieldExpansionRef,
      refreshOpenFieldValues,
      // Duration percentiles
      durationPercentiles,
      durationPercentilesLoading,
      durationPercentileErrMsg,
      hasDurationPercentiles,
      durationPercentileRows,
      formatTimeWithSuffix,
      formatPercentile,
      getValueMapper,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:GroupedFieldList): fixed table-layout + block rows on the child
   OTable's <table>, and field-row label/overlay/container overrides on the child
   FieldRow DOM — reached through child components, so not expressible as utilities. */
.index-menu .index-table :deep(table) {
  display: table;
  table-layout: fixed !important;
}

.index-menu .index-table :deep(thead) {
  display: none;
}

.index-menu .index-table :deep(tr) {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel row gap must not scale with text or it smears at fractional zoom */
  margin-bottom: 1px;
}

.index-menu .index-table :deep(tbody),
.index-menu .index-table :deep(tr),
.index-menu .index-table :deep(td) {
  width: 100%;
  display: block;
  height: fit-content;
  overflow: hidden;
}

.index-menu .index-table :deep(thead tr),
.index-menu .index-table :deep(tbody td) {
  height: auto;
}

.index-menu :deep(.field_list) {
  padding: 0;
  margin-bottom: 0.125rem;
  position: relative;
  overflow: visible;
  cursor: default;
}

/* Vertical padding only — the horizontal inset comes from OFieldList's group
   header (--spacing-page-edge) so this list lines up with the page header. */
.index-menu :deep(.field_list.field-group-header) {
  font-weight: 600;
  font-size: var(--text-xs);
  padding-block: 0.25rem;
}

.index-menu :deep(.field_list .field_label) {
  pointer-events: none;
  font-size: var(--text-compact);
  position: relative;
  display: inline;
  z-index: 2;
  left: 0;
}

.index-menu :deep(.field_list .field-container) {
  height: 1.5625rem;
}

.index-menu :deep(.field_list .field_overlay) {
  position: absolute;
  height: 100%;
  right: 0;
  top: 0;
  z-index: 5;
  padding: 0 0.375rem;
  visibility: hidden;
  display: flex;
  align-items: center;
}

.index-menu :deep(.field_list.selected .field_overlay) {
  background-color: var(--color-interactive-hover-bg);
}

.index-table :deep(table) {
  width: 100%;
  table-layout: fixed;
}

/* Touch has no hover — keep the field quick-actions visible. */
@media (max-width: 47.99rem) {
  .index-menu :deep(.field_list .field_overlay) {
    visibility: visible;
  }
}

.index-table :deep(table .field-container:hover .field_overlay) {
  visibility: visible;
}

.index-table :deep(table .field_list.selected) {
  background-color: var(--color-interactive-hover-bg);
}
</style>
