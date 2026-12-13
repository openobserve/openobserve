// Copyright 2026 OpenObserve Inc.

import { ref, shallowRef, watch, type Ref } from "vue";
import type { TranslateFn } from "@/types/i18n";
import useFieldValuesStream, {
  type FieldValuesRequest,
  type FieldValuesState,
} from "@/composables/useFieldValuesStream";
import type { SearchObject } from "@/composables/useLogs/searchState";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { FieldValuesStatus, PanelField, ValuesRequest } from "../fieldPanel.types";
import { useStaleFieldCounts } from "../useStaleFieldCounts";
import {
  valuesTimeRange,
  type TimeRange,
  type ValuesPlan,
  type ValuesQuery,
} from "./logsValuesPlan";

export interface LogsValuesDeps {
  searchObj: SearchObject;
  t: TranslateFn;
  pageSize: () => number;
  showFtsFieldValues: () => boolean;
  buildValuesPlan: (
    name: string,
    streams: string[],
    range: TimeRange,
    query: ValuesQuery,
  ) => ValuesPlan;
  captureValuesQuery: () => ValuesQuery;
  /** Identifies the stream set; open lists are dropped when it changes. */
  streamsKey: () => string;
}

export interface LogsValuesSource {
  expandedFields: Ref<string[]>;
  fieldValues: Ref<Record<string, FieldValuesState>>;
  closeAll: () => void;
  openField: (field: PanelField) => void;
  closeField: (name: string) => void;
  searchValues: (name: string, term: string) => void;
  loadMoreValues: (name: string) => void;
  valuesRequest: (field: PanelField) => ValuesRequest;
  /** Records what a starting run asks and returns the run's id; nothing reads it until that run succeeds. */
  noteRun: () => number;
  /** The run with this id succeeded: it becomes the last run and each open field read from another query is marked. */
  markStaleFields: (id: number) => void;
  valuesStatus: (field: PanelField) => FieldValuesStatus | null;
  /** Recounts one field for the last run. */
  refreshValues: (name: string) => void;
  /** True when an open field's counts come from SQL whose WHERE the values API drops. */
  countsWholeStream: (field: PanelField) => boolean;
}

interface RunContext {
  range: TimeRange;
  /** A relative range is keyed by its period, so a re-run of "last 1 hour" is the same query. */
  rangeKey: string;
  query: ValuesQuery;
  streamsKey: string;
}

interface PinnedRequest {
  size: number | undefined;
  range: TimeRange;
  payloads: FieldValuesRequest[];
  key: string;
  wholeStream: boolean;
}

// A field's request leaves out its own condition, so an edit to that condition alone changes nothing it reads.
const planKey = (rangeKey: string, plan: ValuesPlan) =>
  JSON.stringify([
    rangeKey,
    plan.error ?? null,
    plan.payloads.map((payload) => [
      payload.stream_name,
      payload.sql,
      payload.regions,
      payload.clusters,
    ]),
  ]);

export function useLogsValuesSource(deps: LogsValuesDeps): LogsValuesSource {
  const { searchObj, t } = deps;
  const {
    fieldValues,
    fieldValuesFinalizedValues,
    fetchFieldValues,
    fetchMoreFieldValues,
    isFetchSettled,
    rememberUnfiltered,
    restoreUnfiltered,
    forgetUnfiltered,
    cancelFieldStream,
    cancelAllFieldStreams,
    resetFieldValues,
    setFieldError,
  } = useFieldValuesStream(t);

  const expandedFields = ref<string[]>([]);
  const payloadsPerField = ref<Record<string, FieldValuesRequest[]>>({});
  const sizePerField = ref<Record<string, number>>({});
  const keywordPerField = ref<Record<string, string>>({});
  const pinnedRange = ref<Record<string, TimeRange>>({});
  const pinnedStreams: Record<string, string[]> = {};
  const pinnedKey: Record<string, string> = {};
  const pinnedWholeStream = ref<Record<string, boolean>>({});
  const lastRun = shallowRef<RunContext | null>(null);
  // Runs started but not yet succeeded, by id; a context is null when its query could not be read.
  const notedRuns = new Map<number, RunContext | null>();
  let runIds = 0;

  const rangeKeyOf = (range: TimeRange) => {
    const datetime = searchObj.data.datetime;
    return datetime.type === "relative" && searchObj.data.stream.streamType !== "enrichment_tables"
      ? `relative:${datetime.relativeTimePeriod}`
      : `absolute:${range.startTime}-${range.endTime}`;
  };

  const liveContext = (): RunContext => {
    const range = valuesTimeRange(searchObj);
    return {
      range,
      rangeKey: rangeKeyOf(range),
      query: deps.captureValuesQuery(),
      streamsKey: deps.streamsKey(),
    };
  };

  const ofTheseStreams = (context: RunContext | null | undefined) =>
    context?.streamsKey === deps.streamsKey() ? context : null;

  // Counts follow the last successful run, so an edit not yet run does not change what a field reads.
  const runContext = (): RunContext => ofTheseStreams(lastRun.value) ?? liveContext();

  const planFor = (name: string, streams: string[], context: RunContext) =>
    deps.buildValuesPlan(name, streams, context.range, context.query);

  const counts = useStaleFieldCounts<PinnedRequest>({
    fieldValues,
    matchesLastRun: (name) => {
      const run = ofTheseStreams(lastRun.value);
      const streams = pinnedStreams[name];
      return (
        !run || !streams || pinnedKey[name] === planKey(run.rangeKey, planFor(name, streams, run))
      );
    },
    saveRequest: (name) => ({
      size: sizePerField.value[name],
      range: pinnedRange.value[name],
      payloads: payloadsPerField.value[name] ?? [],
      key: pinnedKey[name],
      wholeStream: !!pinnedWholeStream.value[name],
    }),
    restoreRequest: (name, request) => {
      if (request.size === undefined) delete sizePerField.value[name];
      else sizePerField.value[name] = request.size;
      pinnedRange.value[name] = request.range;
      payloadsPerField.value[name] = request.payloads;
      pinnedKey[name] = request.key;
      pinnedWholeStream.value[name] = request.wholeStream;
    },
    // A recount that asks no stream brought no counts, so the old ones stay.
    recountFailed: (name, state) => !!state.errMsg || !payloadsPerField.value[name]?.length,
  });

  const isExpandable = (field: PanelField) =>
    field.isSchemaField && field.showValues && !(field.ftsKey && !deps.showFtsFieldValues());

  // The list is reset before the run is read, so a query that cannot be read still leaves a state behind.
  const startFieldValues = (name: string, streams: string[], keepValues = false) => {
    sizePerField.value[name] = deps.pageSize();
    forgetUnfiltered(name);
    cancelFieldStream(name);
    resetFieldValues(name, true, keepValues);
    const context = runContext();
    const plan = planFor(name, streams, context);
    pinnedRange.value[name] = context.range;
    pinnedStreams[name] = streams;
    pinnedKey[name] = planKey(context.rangeKey, plan);
    pinnedWholeStream.value[name] = !!plan.wholeStream;
    payloadsPerField.value[name] = plan.payloads;
    if (plan.error !== undefined) {
      setFieldError(name, plan.error);
      return;
    }
    if (!plan.payloads.length) {
      fieldValues.value[name].isLoading = false;
      return;
    }
    const keyword = keywordPerField.value[name];
    fetchFieldValues(
      keyword ? plan.payloads.map((payload) => ({ ...payload, keyword })) : plan.payloads,
    );
  };

  const openField = (field: PanelField) => {
    if (!isExpandable(field)) return;
    const name = field.name;
    counts.clearStatus(name);
    if (!expandedFields.value.includes(name)) {
      expandedFields.value = [...expandedFields.value, name];
    }
    delete keywordPerField.value[name];
    try {
      startFieldValues(name, field.streams ?? searchObj.data.stream.selectedStream);
    } catch {
      fieldValues.value[name].isLoading = false;
      toast({ variant: "error", message: t("logs.indexList.errorFetchingFieldValues") });
    }
  };

  const closeField = (name: string) => {
    cancelFieldStream(name);
    delete payloadsPerField.value[name];
    delete sizePerField.value[name];
    delete keywordPerField.value[name];
    delete pinnedRange.value[name];
    delete pinnedStreams[name];
    delete pinnedKey[name];
    delete pinnedWholeStream.value[name];
    counts.clearStatus(name);
    forgetUnfiltered(name);
    resetFieldValues(name);
    expandedFields.value = expandedFields.value.filter((id) => id !== name);
  };

  // Clearing the search puts back the list it started from, so no request is sent.
  const searchValues = (name: string, term: string) => {
    keywordPerField.value[name] = term;
    if (!term) {
      const size = restoreUnfiltered(name);
      if (size !== null) {
        sizePerField.value[name] = size;
        return;
      }
    } else {
      rememberUnfiltered(name, sizePerField.value[name] ?? deps.pageSize());
    }
    sizePerField.value[name] = deps.pageSize();
    delete fieldValuesFinalizedValues.value[name];
    const payloads = payloadsPerField.value[name];
    if (!payloads?.length) return;
    cancelFieldStream(name);
    resetFieldValues(name, true);
    fetchFieldValues(payloads.map((payload) => ({ ...payload, keyword: term || undefined })));
  };

  const loadMoreValues = (name: string) => {
    const payloads = payloadsPerField.value[name];
    if (!payloads?.length || !isFetchSettled(name)) return;
    const previous = sizePerField.value[name] ?? deps.pageSize();
    const size = previous + deps.pageSize();
    sizePerField.value[name] = size;
    const keyword = keywordPerField.value[name];
    const pinned = pinnedRange.value[name];
    fetchMoreFieldValues(
      payloads.map((payload) => ({
        ...payload,
        size,
        ...(pinned ? { start_time: pinned.startTime, end_time: pinned.endTime } : {}),
        ...(keyword ? { keyword } : {}),
      })),
      name,
      () => {
        sizePerField.value[name] = previous;
      },
    );
  };

  const resetValues = () => {
    cancelAllFieldStreams();
    expandedFields.value = [];
    payloadsPerField.value = {};
    sizePerField.value = {};
    keywordPerField.value = {};
    pinnedRange.value = {};
    pinnedWholeStream.value = {};
    for (const name of Object.keys(pinnedKey)) {
      delete pinnedStreams[name];
      delete pinnedKey[name];
    }
    counts.clearAll();
    fieldValues.value = {};
  };

  // Open lists belong to the streams they were fetched from.
  watch(() => deps.streamsKey(), resetValues);

  const noteRun = () => {
    let context: RunContext | null;
    try {
      context = liveContext();
    } catch {
      context = null;
    }
    notedRuns.set(++runIds, context);
    return runIds;
  };

  // A run that failed or was cancelled is never named here; a later success forgets it with every older run.
  const markStaleFields = (id: number) => {
    if (!notedRuns.has(id)) return;
    const context = notedRuns.get(id);
    for (const noted of notedRuns.keys()) if (noted <= id) notedRuns.delete(noted);
    // A run whose query could not be read leaves the last run and its marks as they are.
    if (!context) return;
    lastRun.value = context;
    for (const name of expandedFields.value) {
      if (!counts.isRecounting(name)) counts.markStale(name);
    }
  };

  const refreshValues = (name: string) => {
    if (!expandedFields.value.includes(name) || !pinnedStreams[name]) return;
    counts.recount(name, () => {
      try {
        startFieldValues(name, pinnedStreams[name], true);
      } catch {
        setFieldError(name, t("logs.indexList.errorFetchingFieldValues"));
      }
    });
  };

  const valuesStatus = (field: PanelField): FieldValuesStatus | null =>
    counts.valuesStatus(field.name);

  // Read from the request the shown counts came from, not from the editor.
  const countsWholeStream = (field: PanelField): boolean => !!pinnedWholeStream.value[field.name];

  const valuesRequest = (field: PanelField): ValuesRequest => {
    const range = pinnedRange.value[field.name] ?? valuesTimeRange(searchObj);
    return {
      streamName: field.streams?.[0] ?? searchObj.data.stream.selectedStream[0] ?? "",
      streamType: searchObj.data.stream.streamType,
      startTime: range.startTime,
      endTime: range.endTime,
      whereClause: "",
    };
  };

  return {
    expandedFields,
    fieldValues,
    closeAll: resetValues,
    openField,
    closeField,
    searchValues,
    loadMoreValues,
    valuesRequest,
    noteRun,
    markStaleFields,
    valuesStatus,
    refreshValues,
    countsWholeStream,
  };
}
