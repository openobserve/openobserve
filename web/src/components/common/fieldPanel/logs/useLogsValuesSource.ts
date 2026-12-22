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
import { relativeRangeKey } from "../relativeRangeKey";
import { useStaleFieldCounts } from "../useStaleFieldCounts";
import {
  valuesTimeRange,
  type TimeRange,
  type ValuesPlan,
  type ValuesQuery,
} from "./logsValuesPlan";

/** What started a run: an auto-refresh tick, or the user's own Run; neither for an auto run. */
export interface RunOrigin {
  tick?: boolean;
  manual?: boolean;
}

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
  /** The text the field's list is filtered by. */
  valueSearchTerm: (name: string) => string;
  /** Records what a starting run asks and returns the run's id; nothing reads it until that run succeeds. Any run but a tick stops every refresh. */
  noteRun: (run?: RunOrigin) => number;
  /** The run with this id brought results: it becomes the last run and, unless it was an auto-refresh tick, marks each open field read from another query or before the user's own run. */
  markStaleFields: (id: number) => void;
  valuesStatus: (field: PanelField) => FieldValuesStatus | null;
  /** Recounts one field for the last run. */
  refreshValues: (name: string) => void;
  /** True when an open field's counts come from SQL whose WHERE the values API drops. */
  countsWholeStream: (field: PanelField) => boolean;
}

interface RunContext {
  range: TimeRange;
  /** A relative range is keyed by its period, so a re-run of "last 1 hour" is the same query; a calendar one also by its start. */
  rangeKey: string;
  query: ValuesQuery;
  streamsKey: string;
}

interface PinnedRequest {
  size: number | undefined;
  range: TimeRange;
  payloads: FieldValuesRequest[];
  keys: string[];
  keyword: string | undefined;
  wholeStream: boolean;
  manualRun: number;
}

interface NotedRun {
  context: RunContext | null;
  tick: boolean;
  /** The manual run's number; 0 for any other run. */
  manualRun: number;
}

const inAnyOrder = (names: string[] | undefined) => names && [...names].sort();

// A field's request leaves out its own condition, so an edit to that condition alone changes nothing it reads.
const planKeys = (rangeKey: string, plan: ValuesPlan): string[] =>
  plan.comparable.map((queries) =>
    JSON.stringify([
      rangeKey,
      plan.error ?? null,
      plan.payloads.map((payload) => [
        payload.stream_name,
        inAnyOrder(payload.regions),
        inAnyOrder(payload.clusters),
      ]),
      queries,
    ]),
  );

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
    forgetStreamParts,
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
  const pinnedKeys: Record<string, string[]> = {};
  const pinnedWholeStream = ref<Record<string, boolean>>({});
  // The manual run each field's counts are as new as; an older number than the last landed one is stale.
  const pinnedManualRun: Record<string, number> = {};
  const lastRun = shallowRef<RunContext | null>(null);
  // Runs started but not yet succeeded, by id; a context is null when its query could not be read.
  const notedRuns = new Map<number, NotedRun>();
  let runIds = 0;
  let manualRuns = 0;
  let landedManualRun = 0;

  const rangeKeyOf = (range: TimeRange) => {
    const datetime = searchObj.data.datetime;
    return datetime.type === "relative" && searchObj.data.stream.streamType !== "enrichment_tables"
      ? relativeRangeKey(datetime.relativeTimePeriod, range.startTime)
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
      if (!run || !streams) return true;
      if (pinnedManualRun[name] < landedManualRun) return false;
      const runKeys = planKeys(run.rangeKey, planFor(name, streams, run));
      return !!pinnedKeys[name]?.some((key) => runKeys.includes(key));
    },
    saveRequest: (name) => ({
      size: sizePerField.value[name],
      range: pinnedRange.value[name],
      payloads: payloadsPerField.value[name] ?? [],
      keys: pinnedKeys[name],
      keyword: keywordPerField.value[name],
      wholeStream: !!pinnedWholeStream.value[name],
      manualRun: pinnedManualRun[name],
    }),
    restoreRequest: (name, request) => {
      forgetStreamParts(name);
      if (request.size === undefined) delete sizePerField.value[name];
      else sizePerField.value[name] = request.size;
      pinnedRange.value[name] = request.range;
      payloadsPerField.value[name] = request.payloads;
      pinnedKeys[name] = request.keys;
      if (request.keyword === undefined) delete keywordPerField.value[name];
      else keywordPerField.value[name] = request.keyword;
      pinnedWholeStream.value[name] = request.wholeStream;
      pinnedManualRun[name] = request.manualRun;
    },
    cancelRequest: cancelFieldStream,
    askedNothing: (name) => !payloadsPerField.value[name]?.length,
  });

  const isExpandable = (field: PanelField) =>
    field.isSchemaField && field.showValues && !(field.ftsKey && !deps.showFtsFieldValues());

  // The list is reset before the run is read, so a query that cannot be read still leaves a state behind.
  const startFieldValues = (name: string, streams: string[], keepValues = false) => {
    sizePerField.value[name] = deps.pageSize();
    forgetUnfiltered(name);
    cancelFieldStream(name);
    resetFieldValues(name, true, keepValues);
    pinnedStreams[name] = streams;
    // With no run to follow the field reads the range as it is now, so it is as new as a run still loading.
    pinnedManualRun[name] = ofTheseStreams(lastRun.value) ? landedManualRun : manualRuns;
    const context = runContext();
    const plan = planFor(name, streams, context);
    pinnedRange.value[name] = context.range;
    pinnedKeys[name] = planKeys(context.rangeKey, plan);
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
      // A field with nothing to ask has nothing to try again.
      if (payloadsPerField.value[name].length) counts.trackLoad(name);
    } catch {
      setFieldError(name, t("logs.indexList.errorFetchingFieldValues"));
      counts.trackLoad(name);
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
    delete pinnedKeys[name];
    delete pinnedManualRun[name];
    delete pinnedWholeStream.value[name];
    counts.clearStatus(name);
    forgetUnfiltered(name);
    resetFieldValues(name);
    expandedFields.value = expandedFields.value.filter((id) => id !== name);
  };

  // Clearing the search puts back the list it started from, so no request is sent.
  const searchValues = (name: string, term: string) => {
    const shownTerm = keywordPerField.value[name];
    keywordPerField.value[name] = term;
    if (!term) {
      const size = restoreUnfiltered(name);
      if (size !== null) {
        sizePerField.value[name] = size;
        return;
      }
    } else if (!shownTerm) {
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
    for (const name of Object.keys(pinnedStreams)) {
      delete pinnedStreams[name];
      delete pinnedKeys[name];
      delete pinnedManualRun[name];
    }
    counts.clearAll();
    fieldValues.value = {};
  };

  // Open lists and runs belong to the streams they read; a run that started with the new streams stays.
  watch(
    () => deps.streamsKey(),
    () => {
      resetValues();
      lastRun.value = ofTheseStreams(lastRun.value);
      for (const [id, { context }] of notedRuns) if (!ofTheseStreams(context)) notedRuns.delete(id);
    },
  );

  const noteRun = ({ tick = false, manual = false }: RunOrigin = {}) => {
    if (!tick) counts.stopRecounts();
    let context: RunContext | null;
    try {
      context = liveContext();
    } catch {
      context = null;
    }
    notedRuns.set(++runIds, { context, tick, manualRun: manual ? ++manualRuns : 0 });
    return runIds;
  };

  // A run that brought no results is never named here; a later one that did forgets it with every older run.
  const markStaleFields = (id: number) => {
    const run = notedRuns.get(id);
    if (!run) return;
    for (const noted of notedRuns.keys()) if (noted <= id) notedRuns.delete(noted);
    // A run whose query could not be read leaves the last run and its marks as they are.
    if (!run.context) return;
    lastRun.value = run.context;
    if (run.manualRun) landedManualRun = run.manualRun;
    if (!run.tick) expandedFields.value.forEach(counts.markStale);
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
    valueSearchTerm: (name) => keywordPerField.value[name] ?? "",
    noteRun,
    markStaleFields,
    valuesStatus,
    refreshValues,
    countsWholeStream,
  };
}
