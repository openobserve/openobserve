// Copyright 2026 OpenObserve Inc.

import { computed, ref, watch, type ComputedRef } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import useLogs from "@/composables/useLogs";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { useSearchBar } from "@/composables/useLogs/useSearchBar";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { searchState } from "@/composables/useLogs/searchState";
import { useSearchQuery } from "@/composables/useLogs/useSearchQuery";
import { useStreamFields } from "@/composables/useLogs/useStreamFields";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { ActiveFilterValues } from "./activeFilterValues";
import type { FieldPanelCapabilities, FieldPanelSource, PanelField } from "./fieldPanel.types";
import { useLogsPickerSource, type QuickPickGroup } from "./logs/useLogsPickerSource";
import { createValuesPlanner } from "./logs/logsValuesPlan";
import { useLogsValuesSource, type RunOrigin } from "./logs/useLogsValuesSource";
import { useLogsInterestingFields } from "./logs/useLogsInterestingFields";
import { useLogsFooterTabs, LOGS_FIELD_PANEL_CAPABILITIES } from "./logs/useLogsFooterTabs";
import { mixedTypeFields } from "./logs/valueTypeConflicts";
import {
  buildLogsValueFilter,
  logsFilterFieldNames,
  readLogsActiveFilters,
} from "./logs/logsValueFilters";

export { LOGS_FIELD_PANEL_CAPABILITIES };
export { QUICK_PICK_LIMIT } from "./logs/useLogsPickerSource";
export { quoteSchemaFieldsInWhere } from "./logs/logsValuesPlan";

const EMPTY_SET: Set<string> = new Set();

export interface LogsFieldSourceOptions {
  /** Rewrites the SQL SELECT list after a field joined or left the interesting set. */
  onInterestingFieldChange: (field: PanelField, isFieldExistInSQL: boolean) => void;
}

export interface LogsFieldSource extends FieldPanelSource {
  capabilities: ComputedRef<FieldPanelCapabilities>;
  showBackToLogs: ComputedRef<boolean>;
  backToLogs: () => void;
  /** Closes every open values list and cancels its fetch, as unmounting the old sidebar did. */
  closeAllValues: () => void;
  quickPickGroups: ComputedRef<QuickPickGroup[]>;
  quickPickMoreCount: ComputedRef<number>;
  quickSelectStream: (name: string) => void;
  onPickerHeaderAction: (option: { value?: unknown }) => void;
  /** Records what a starting run asks and returns its id; nothing reads it until that run brings results. */
  noteRun: (run?: RunOrigin) => number;
  /** Called once the run with this id brought results: marks each open field whose counts came from another query or from before the user's own run, unless it was a tick. */
  markStaleFields: (id: number) => void;
  /** Called once the run with this id ended without results or was replaced. */
  forgetRun: (id: number) => void;
}

type RunFollower = Pick<LogsFieldSource, "noteRun" | "markStaleFields" | "forgetRun">;

/**
 * Follows the grid runs: `note` records a full run as it starts, and the run that brings rows, whole or cut
 * short by a cancel, marks stale fields. Only the current grid run ends, so the latest note is the one that lands.
 */
export const followGridRuns = (
  source: RunFollower,
  onRunSettled: (listener: (run: { error: unknown }) => void) => () => unknown,
): {
  note: (run: RunOrigin) => void;
  cancelled: (hasRows: boolean) => void;
  stop: () => unknown;
} => {
  let gridRun: number | undefined;
  const end = (landed: boolean) => {
    const id = gridRun;
    gridRun = undefined;
    if (id === undefined) return;
    if (landed) source.markStaleFields(id);
    else source.forgetRun(id);
  };
  const stop = onRunSettled((run) => end(!run.error));
  return {
    note: (run) => {
      end(false);
      gridRun = source.noteRun(run);
    },
    cancelled: end,
    stop,
  };
};

/** Notes a Patterns run, then marks stale fields once it succeeds. */
export const followPatternsRun = async (
  source: RunFollower,
  extract: () => Promise<boolean | undefined>,
  origin: RunOrigin = {},
): Promise<void> => {
  const run = source.noteRun(origin);
  let landed: boolean | undefined;
  try {
    landed = await extract();
  } finally {
    if (landed) source.markStaleFields(run);
    else source.forgetRun(run);
  }
};

const toPanelField = (row: Record<string, unknown>): PanelField => {
  const type = String(row.dataType ?? row.type ?? "");
  return {
    ...row,
    name: String(row.name),
    type,
    dataType: type,
    ftsKey: row.ftsKey === true,
    isSchemaField: row.isSchemaField !== false,
    showValues: row.showValues !== false,
    isGroup: row.label === true,
    groupName: row.label === true ? String(row.name) : undefined,
  } as PanelField;
};

export default function useLogsFieldSource(options: LogsFieldSourceOptions): LogsFieldSource {
  const store = useStore();
  const { t } = useI18nTyped();
  const { reorderSelectedFields, getFilterExpressionByFieldType, extractValueQuery } = useLogs(t);
  const { filterHitsColumns, extractFields, getStreamList } = useStreamFields();
  const { searchObj, streamSchemaFieldsIndexMapping } = searchState();
  const { onStreamChange } = useSearchBar(t);
  const { resolveWhereForStream } = useSearchQuery(t);
  const { fnParsedSQL, fnUnparsedSQL, updatedLocalLogFilterField } = logsUtils();
  const autoRun = useLogsAutoRun();

  const timestampColumn = () => store.state.zoConfig?.timestamp_column || "_timestamp";

  const picker = useLogsPickerSource({ searchObj, onStreamChange, getStreamList });
  const { selectedStreams, streamType } = picker;
  // The page sorts the selected streams in place, so the key must not depend on their order.
  const streamsKey = () => `${streamType.value}:${[...selectedStreams.value].sort().join(",")}`;

  const footer = useLogsFooterTabs({
    searchObj,
    userDefinedSchemasEnabled: () => store.state.zoConfig.user_defined_schemas_enabled === true,
    defaultFieldList: () => store.state.zoConfig.log_page_default_field_list,
    streamSchemaFieldsIndexMapping,
    extractFields: () => extractFields(),
  });

  const fields = computed<PanelField[]>(() => {
    // Deselecting every stream clears only the full list, so the interesting one would linger.
    if (!searchObj.data.stream.selectedStream.length) return [];
    const source = footer.showOnlyInterestingFields.value
      ? searchObj.data.stream.selectedInterestingStreamFields
      : searchObj.data.stream.selectedStreamFields;
    return (source ?? []).map(toPanelField);
  });

  const fieldsStreamsKey = ref("");
  // A stream switch first assigns the raw schema, then the grouped list; only the settled list belongs to the streams.
  watch(
    () =>
      [
        searchObj.data.stream.selectedStreamFields,
        searchObj.loadingStream || searchObj.loadingFieldGroups,
      ] as const,
    ([rows, busy]) => {
      if (rows?.length && !busy) fieldsStreamsKey.value = streamsKey();
    },
    { immediate: true },
  );
  // A re-run refetches the schema of the same streams, so their fields stay up instead of flashing to the skeleton.
  const loading = computed(
    () =>
      (searchObj.loadingStream || searchObj.loadingFieldGroups) &&
      (!searchObj.data.stream.selectedStreamFields?.length ||
        fieldsStreamsKey.value !== streamsKey()),
  );

  const search = computed<string>({
    get: () => searchObj.data.stream.filterField,
    set: (value) => {
      searchObj.data.stream.filterField = value;
    },
  });

  // Collapse state is keyed by the stream set so a remount or the mobile drawer keeps it.
  const collapsedByStreams = ref<Record<string, Set<string>>>({});
  const collapsedGroups = computed<Set<string>>({
    get: () => collapsedByStreams.value[streamsKey()] ?? EMPTY_SET,
    set: (groups) => {
      collapsedByStreams.value[streamsKey()] = groups;
    },
  });
  const toggleGroup = (group: string) => {
    const next = new Set(collapsedGroups.value);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    collapsedGroups.value = next;
  };

  const { toggleInteresting } = useLogsInterestingFields({
    searchObj,
    streamSchemaFieldsIndexMapping,
    timestampColumn,
    defaultInterestingFields: () =>
      new Set<string>(store.state?.zoConfig?.default_quick_mode_fields || []),
    showOnlyInterestingFields: footer.showOnlyInterestingFields,
    onChange: options.onInterestingFieldChange,
  });

  const tableColumns = computed<string[]>(() => searchObj.data.stream.selectedFields);

  // Quick mode selects only the interesting fields, so a column outside them stays blank until it joins.
  const selectColumnInQuickMode = (field: PanelField) => {
    const { meta } = searchObj;
    if (!meta.quickMode || field.isInterestingField === true) return;
    if (field.name === timestampColumn()) return;
    // Hit-only fields cannot be starred and a hand-written SELECT is the user's own, so the cells stay blank.
    if (meta.sqlMode || field.isSchemaField === false) {
      toast({ variant: "warning", message: t("search.quickModeColumnBlank") });
      return;
    }
    toggleInteresting(field);
    autoRun.request("filter");
  };

  const toggleColumn = (field: PanelField) => {
    // An explicit pick clears the system-pick marker so the selection persists.
    searchObj.meta.isFtsDefaultColumn = false;
    let selected: string[] = reorderSelectedFields();
    const removing = selected.includes(field.name);
    if (removing) selected = selected.filter((v) => v !== field.name);
    else selected.push(field.name);
    searchObj.data.stream.selectedFields = selected.filter((v) => v !== timestampColumn());
    searchObj.organizationIdentifier = store.state.selectedOrganization.identifier;
    updatedLocalLogFilterField();
    filterHitsColumns();
    if (!removing) selectColumnInQuickMode(field);
  };

  const resetColumns = () => {
    searchObj.meta.isFtsDefaultColumn = false;
    searchObj.data.stream.selectedFields = [];
    updatedLocalLogFilterField();
  };

  const sidebarFieldNames = computed(() => logsFilterFieldNames(searchObj));

  const activeFilters = computed<ActiveFilterValues>(() =>
    readLogsActiveFilters(searchObj, fnParsedSQL, sidebarFieldNames.value),
  );

  const { buildValuesPlan, captureValuesQuery } = createValuesPlanner({
    searchObj,
    zoConfig: () => store.state.zoConfig,
    t,
    fnParsedSQL,
    fnUnparsedSQL,
    extractValueQuery,
    resolveWhereForStream,
  });

  const values = useLogsValuesSource({
    searchObj,
    t,
    pageSize: () => store.state.zoConfig?.query_values_default_num || 10,
    showFtsFieldValues: () => store.state.zoConfig?.show_fts_field_values ?? false,
    buildValuesPlan,
    captureValuesQuery,
    streamsKey,
  });

  // Only shown when the values API drops the WHERE, since the counts then disagree with the results.
  const valuesCaption = (field: PanelField) =>
    values.countsWholeStream(field)
      ? {
          text: t("traces.results.fieldValueCountsWholeStreamCaption"),
          testId: "logs-field-values-whole-stream-caption",
        }
      : null;

  const addFilter = (expression: string) => {
    if (searchObj.meta.sqlMode === true) {
      const fieldAndOperator = expression.match(/^([^=!<>\s()"]+)(\s*(?:!=|=)\s*.*)$/);
      if (fieldAndOperator) {
        searchObj.data.stream.addToFilter = `${quoteSqlIdentifierIfNeeded(fieldAndOperator[1])}${fieldAndOperator[2]}`;
        return;
      }
    }
    searchObj.data.stream.addToFilter = expression;
  };

  const addValueFilters = (name: string, include: string[], exclude: string[]) => {
    if (!include.length && !exclude.length) return;
    const filter = buildLogsValueFilter(
      searchObj,
      getFilterExpressionByFieldType,
      name,
      include,
      exclude,
    );
    if (!filter) {
      toast({ variant: "error", message: t("logs.indexList.failedToGenerateFilterExpressions") });
      return;
    }
    searchObj.data.stream.addToFilter = filter;
  };

  const mixedTypes = computed(() =>
    mixedTypeFields(
      searchObj.data.streamResults?.list ?? [],
      searchObj.data.stream.selectedStream ?? [],
    ),
  );

  const valueFiltersBlockedReason = (field: PanelField) =>
    mixedTypes.value.has(field.name) ? t("search.valueTypesDiffer") : null;

  const removeFieldFilter = (name: string) => {
    searchObj.data.stream.removeFilterField = name;
  };

  return {
    streams: picker.streams,
    selectedStreams,
    streamType,
    fields,
    loading,
    // Several streams group by stream; one stream keeps the semantic layout.
    get groupingMode() {
      return selectedStreams.value.length > 1 ? "common-per-stream" : "semantic";
    },
    search,
    collapsedGroups,
    expandedFields: values.expandedFields,
    fieldValues: values.fieldValues,
    activeIncludeValues: computed(() => activeFilters.value.include),
    activeExcludeValues: computed(() => activeFilters.value.exclude),
    tableColumns,
    picker: picker.picker,
    footerSchemaTab: footer.footerSchemaTab,
    footerInterestingOnly: footer.showOnlyInterestingFields,
    valuesRequest: values.valuesRequest,
    valuesCaption,
    valueSearchTerm: (field) => values.valueSearchTerm(field.name),
    valuesStatus: values.valuesStatus,
    refreshValues: values.refreshValues,
    noteRun: values.noteRun,
    markStaleFields: values.markStaleFields,
    forgetRun: values.forgetRun,
    selectStreams: picker.selectStreams,
    changeStreamType: picker.changeStreamType,
    refreshStreams: picker.refreshStreams,
    setSearch: (value: string) => {
      search.value = value;
    },
    toggleGroup,
    closeAllValues: values.closeAll,
    openField: values.openField,
    closeField: values.closeField,
    searchValues: values.searchValues,
    loadMoreValues: values.loadMoreValues,
    addFilter,
    addValueFilters,
    valueFiltersBlockedReason,
    removeFieldFilter,
    toggleColumn,
    toggleInteresting,
    footerToggle: footer.footerToggle,
    resetColumns,
    capabilities: footer.capabilities,
    showBackToLogs: picker.showBackToLogs,
    backToLogs: picker.backToLogs,
    quickPickGroups: picker.quickPickGroups,
    quickPickMoreCount: picker.quickPickMoreCount,
    quickSelectStream: picker.quickSelectStream,
    onPickerHeaderAction: picker.onPickerHeaderAction,
  };
}
