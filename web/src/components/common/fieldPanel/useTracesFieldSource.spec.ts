// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, reactive } from "vue";
import { createStore } from "vuex";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { b64DecodeUnicode } from "@/utils/zincutils";

const awsConfig = vi.hoisted(() => ({ isEnterprise: "false", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: awsConfig }));

const correlation = vi.hoisted(() => ({
  keyFieldsByOrg: {} as Record<string, Promise<Record<string, unknown>>>,
}));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: toastMock,
}));
// The adapter must be created in setup: a watcher-created instance has no store to read the org from.
vi.mock("@/composables/useServiceCorrelation", async () => {
  const { useStore } = await import("vuex");
  return {
    useServiceCorrelation: () => {
      const store = useStore();
      const org = () => store.state.selectedOrganization.identifier as string;
      return {
        loadSemanticGroups: vi.fn(async () => []),
        loadKeyFields: vi.fn(() => correlation.keyFieldsByOrg[org()]),
        loadFieldGrouping: vi.fn(async () => ({})),
      };
    },
  };
});

const valuesMock = vi.hoisted(() => ({
  fetchFieldValues: vi.fn(),
  cancelFieldStream: vi.fn(),
  cancelAllFieldStreams: vi.fn(),
  resetFieldValues: vi.fn(),
}));
const realStream = vi.hoisted(() => ({
  on: false,
  sent: [] as Record<string, unknown>[],
  inFlight: [] as {
    payload: Record<string, unknown>;
    handlers: Record<string, (...args: unknown[]) => void>;
  }[],
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (
      payload: { queryReq: Record<string, unknown> },
      handlers: Record<string, (...args: unknown[]) => void>,
    ) => {
      realStream.sent.push(payload.queryReq);
      realStream.inFlight.push({ payload, handlers });
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

vi.mock("@/composables/useFieldValuesStream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useFieldValuesStream")>();
  const { ref: vueRef } = await import("vue");
  return {
    ...actual,
    default: (t: Parameters<typeof actual.default>[0]) => {
      if (realStream.on) return actual.default(t);
      const fieldValues = vueRef<Record<string, unknown>>({});
      return {
        fieldValues,
        fieldValuesFinalizedValues: vueRef({}),
        fieldValuesCurrentSize: vueRef({}),
        fetchFieldValues: valuesMock.fetchFieldValues,
        fetchMoreFieldValues: valuesMock.fetchFieldValues,
        isFetchSettled: () => true,
        rememberUnfiltered: vi.fn(),
        restoreUnfiltered: () => null,
        forgetUnfiltered: vi.fn(),
        cancelFieldStream: valuesMock.cancelFieldStream,
        cancelAllFieldStreams: valuesMock.cancelAllFieldStreams,
        resetFieldValues: (name: string, isLoading = false) => {
          valuesMock.resetFieldValues(name, isLoading);
          fieldValues.value[name] = { values: [], isLoading, hasMore: false, errMsg: "" };
        },
      };
    },
  };
});

const parser = vi.hoisted(() => ({ instance: null as unknown }));
vi.mock("@/composables/useLogs/logsUtils", () => ({
  logsUtils: () => ({
    fnParsedSQL: (query: string) => {
      try {
        return (parser.instance as { astify: (q: string) => unknown }).astify(query);
      } catch {
        return { where: null };
      }
    },
  }),
}));

const traces = vi.hoisted(() => ({
  searchObj: null as unknown,
  updatedLocalLogFilterField: vi.fn(),
}));
vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: traces.searchObj,
    updatedLocalLogFilterField: traces.updatedLocalLogFilterField,
    tracesParser: { value: parser.instance },
  }),
  DEFAULT_TRACE_COLUMNS: {
    spans: ["service_name", "operation_name", "duration", "span_status"],
    traces: ["service_name", "operation_name", "duration", "spans", "status", "service_latency"],
  },
}));

import useTracesFieldSource, {
  buildTracesFieldList,
  buildTracesValueFilter,
  stripTypedFieldCondition,
  mapSpanKindValues,
  TRACES_LOCKED_FIELD_NAMES,
  type TracesFieldSource,
} from "./useTracesFieldSource";
import DurationPercentilesBody from "./DurationPercentilesBody.vue";
import StreamFieldPanel from "./StreamFieldPanel.vue";
import { applyFilterTerm, removeFieldCondition } from "@/utils/traces/filterUtils";
import { MISSING_VALUE_KEY } from "./valueFilterExpression";
import { EMPTY_TEXT_KEY, NULL_CELL_KEY } from "@/utils/query/fieldValueKeys";
import type { FieldPanelCapabilities, PanelField } from "./fieldPanel.types";

const SCHEMA = [
  { name: "_timestamp", type: "Int64" },
  { name: "zebra", type: "Utf8" },
  { name: "service_name", type: "Utf8" },
  { name: "duration", type: "Int64" },
  { name: "_start_time_ns", type: "Int64" },
  { name: "end_time", type: "Int64" },
  { name: "span_kind", type: "Utf8" },
  { name: "body", type: "Utf8" },
  { name: "k8s_pod", type: "Utf8" },
  { name: "k8s_ns", type: "Utf8" },
  { name: "_end_time_ns", type: "Int64" },
];

const FTS_KEYS = new Set(["body"]);

const store = createStore({
  state: {
    selectedOrganization: { identifier: "org" },
    zoConfig: {
      timestamp_column: "_timestamp",
      query_values_default_num: 10,
      show_fts_field_values: false,
    },
  },
});

interface SearchObj {
  loadingStream: boolean;
  meta: {
    loadingFields: boolean;
    searchMode: string;
    sqlMode: boolean;
    scope: string;
    groupBy: string;
  };
  data: {
    editorValue: string;
    datetime: { startTime: number; endTime: number };
    stream: {
      streamLists: { label: string; value: string }[];
      selectedStream: { label: string; value: string };
      selectedStreamFields: PanelField[];
      selectedFields: string[];
      filterField: string;
      addToFilter: string;
      removeFilterField: string;
      userDefinedSchema: string[];
      fieldsInAll: Record<string, string>;
      hasParentColumn: boolean;
      sqlFieldFilter: { field: string; values: string[]; exclude: boolean } | null;
      sqlFieldConditions: Record<string, { text: string; values: string[]; exclude: boolean }>;
      refusedSqlPicks: number;
    };
  };
}

interface Harness {
  wrapper: VueWrapper;
  source: TracesFieldSource;
  searchObj: SearchObj;
  onStreamChangeRequest: ReturnType<typeof vi.fn>;
  onColumnsChange: ReturnType<typeof vi.fn>;
  onGroupByChange: ReturnType<typeof vi.fn>;
}

const makeSearchObj = (): SearchObj =>
  reactive({
    loadingStream: false,
    meta: { loadingFields: false, searchMode: "traces", sqlMode: false, scope: "all", groupBy: "" },
    data: {
      editorValue: "",
      datetime: { startTime: 100, endTime: 200 },
      stream: {
        streamLists: [
          { label: "default", value: "default" },
          { label: "other", value: "other" },
        ],
        selectedStream: { label: "default", value: "default" },
        selectedStreamFields: buildTracesFieldList(SCHEMA, FTS_KEYS, "_timestamp"),
        selectedFields: ["service_name", "operation_name", "duration", "spans", "status"],
        filterField: "",
        addToFilter: "",
        removeFilterField: "",
        userDefinedSchema: [],
        fieldsInAll: {},
        hasParentColumn: false,
        sqlFieldFilter: null,
        sqlFieldConditions: {},
        refusedSqlPicks: 0,
      },
    },
  });

function mountSource(): Harness {
  const searchObj = makeSearchObj();
  traces.searchObj = searchObj;
  const onStreamChangeRequest = vi.fn();
  const onColumnsChange = vi.fn();
  const onGroupByChange = vi.fn();
  let source!: TracesFieldSource;
  const Host = defineComponent({
    setup() {
      source = useTracesFieldSource({ onStreamChangeRequest, onColumnsChange, onGroupByChange });
      return () => h("div");
    },
  });
  const wrapper = mount(Host, { global: { plugins: [store] } });
  return { wrapper, source, searchObj, onStreamChangeRequest, onColumnsChange, onGroupByChange };
}

const fieldByName = (source: TracesFieldSource, name: string) =>
  source.fields.value.find((row) => !row.isGroup && row.name === name) as PanelField;

const lastRequest = () => valuesMock.fetchFieldValues.mock.calls.at(-1)?.[0];
const lastSql = () => b64DecodeUnicode(lastRequest().sql);
const flush = async () => {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
};

describe("buildTracesFieldList", () => {
  const list = buildTracesFieldList(SCHEMA, FTS_KEYS, "_timestamp");
  const names = list.map((field) => field.name);

  it("puts the important fields first in their fixed order, then the schema in its order", () => {
    expect(names).toEqual([
      "duration",
      "service_name",
      "span_status",
      "operation_name",
      "span_kind",
      "trace_id",
      "span_id",
      "reference_parent_span_id",
      "reference_parent_trace_id",
      "start_time",
      "zebra",
      "end_time",
      "body",
      "k8s_pod",
      "k8s_ns",
    ]);
  });

  it("drops the timestamp column and the internal nanosecond columns", () => {
    expect(names).not.toContain("_timestamp");
    expect(names).not.toContain("_start_time_ns");
    expect(names).not.toContain("_end_time_ns");
  });

  it("hides values for identifiers and raw times only", () => {
    const noValues = list.filter((field) => !field.showValues).map((field) => field.name);
    expect(noValues).toEqual([
      "trace_id",
      "span_id",
      "reference_parent_span_id",
      "reference_parent_trace_id",
      "start_time",
      "end_time",
    ]);
  });

  it("marks full-text keys and copies the schema type", () => {
    expect(list.find((field) => field.name === "body")).toMatchObject({
      ftsKey: true,
      dataType: "Utf8",
      type: "Utf8",
      isSchemaField: true,
    });
    expect(list.find((field) => field.name === "duration")?.ftsKey).toBe(false);
  });
});

describe("useTracesFieldSource", () => {
  let harness: Harness;

  beforeEach(() => {
    vi.clearAllMocks();
    parser.instance = new Parser();
    store.state.zoConfig.show_fts_field_values = false;
    store.state.selectedOrganization.identifier = "org";
    correlation.keyFieldsByOrg = {
      org: Promise.resolve({ traces: { fields: ["service_name"], groups: [] } }),
      org2: Promise.resolve({ traces: { fields: ["zebra"], groups: [] } }),
    };
  });

  afterEach(() => {
    harness?.wrapper.unmount();
  });

  describe("fields", () => {
    it("groups the stream's fields with the traces key fields pinned first", async () => {
      harness = mountSource();
      await flush();
      const rows = harness.source.fields.value;
      expect(rows[0]).toMatchObject({ isGroup: true, group: "pinned" });
      expect(rows[1].name).toBe("service_name");
      expect(fieldByName(harness.source, "k8s_pod").group).toBe("k8s");
    });

    it("regroups with the new org's configuration after an org switch", async () => {
      harness = mountSource();
      await flush();
      expect(fieldByName(harness.source, "service_name").group).toBe("pinned");
      store.state.selectedOrganization.identifier = "org2";
      await flush();
      expect(fieldByName(harness.source, "zebra").group).toBe("pinned");
      expect(fieldByName(harness.source, "service_name").group).not.toBe("pinned");
    });

    it("ignores the old org's grouping answer when it lands after the switch", async () => {
      let resolveOld!: (value: Record<string, unknown>) => void;
      correlation.keyFieldsByOrg.org = new Promise((resolve) => {
        resolveOld = resolve;
      });
      harness = mountSource();
      await flush();
      expect(harness.source.fields.value.some((row) => row.isGroup)).toBe(false);
      store.state.selectedOrganization.identifier = "org2";
      await flush();
      resolveOld({ traces: { fields: ["service_name"], groups: [] } });
      await flush();
      expect(fieldByName(harness.source, "zebra").group).toBe("pinned");
      expect(fieldByName(harness.source, "service_name").group).not.toBe("pinned");
    });

    it("locks the default trace columns, with status mapped to span_status", async () => {
      harness = mountSource();
      await flush();
      expect([...TRACES_LOCKED_FIELD_NAMES]).toEqual([
        "service_name",
        "operation_name",
        "duration",
        "spans",
        "span_status",
        "service_latency",
      ]);
      expect(fieldByName(harness.source, "service_name").columnLocked).toBe(true);
      expect(fieldByName(harness.source, "span_status").columnLocked).toBe(true);
      expect(fieldByName(harness.source, "zebra").columnLocked).toBe(false);
    });

    it("hands the panel the stream's defined schema, and none while it has none", () => {
      harness = mountSource();
      expect(harness.source.definedSchemaFields?.value).toBeNull();
      harness.searchObj.data.stream.userDefinedSchema = ["k8s_pod"];
      expect(harness.source.definedSchemaFields?.value?.[0]).toBe("k8s_pod");
    });

    it("keeps the trace key fields on the defined-schema tab when the schema leaves them out", () => {
      harness = mountSource();
      harness.searchObj.data.stream.userDefinedSchema = ["k8s_pod", "trace_id"];
      const defined = harness.source.definedSchemaFields?.value ?? [];
      expect(defined).toEqual(
        expect.arrayContaining([
          "k8s_pod",
          "trace_id",
          "span_id",
          "service_name",
          "operation_name",
          "duration",
        ]),
      );
      expect(defined.filter((name) => name === "trace_id")).toHaveLength(1);
    });

    it("binds the search text and the table columns to the page store", () => {
      harness = mountSource();
      harness.source.setSearch("svc");
      expect(harness.searchObj.data.stream.filterField).toBe("svc");
      expect(harness.source.search.value).toBe("svc");
      expect(harness.source.tableColumns?.value).toEqual(
        harness.searchObj.data.stream.selectedFields,
      );
    });

    it("reports loading while the stream or its fields load", async () => {
      harness = mountSource();
      await flush();
      expect(harness.source.loading.value).toBe(false);
      harness.searchObj.loadingStream = true;
      expect(harness.source.loading.value).toBe(true);
      harness.searchObj.loadingStream = false;
      harness.searchObj.meta.loadingFields = true;
      expect(harness.source.loading.value).toBe(false);
      harness.searchObj.data.stream.selectedStreamFields = [];
      expect(harness.source.loading.value).toBe(true);
    });

    it("reports loading until the grouping config lands, then shows the grouped list", async () => {
      let resolveKeys!: (value: Record<string, unknown>) => void;
      correlation.keyFieldsByOrg.org = new Promise((resolve) => {
        resolveKeys = resolve;
      });
      harness = mountSource();
      await flush();
      expect(harness.source.loading.value).toBe(true);
      resolveKeys({ traces: { fields: ["service_name"], groups: [] } });
      await flush();
      expect(harness.source.loading.value).toBe(false);
      expect(harness.source.fields.value.some((row) => row.isGroup)).toBe(true);
    });

    it("stops loading and keeps the flat list when the grouping config fails", async () => {
      correlation.keyFieldsByOrg.org = Promise.reject(new Error("down"));
      harness = mountSource();
      await flush();
      expect(harness.source.loading.value).toBe(false);
      expect(harness.source.fields.value.some((row) => row.isGroup)).toBe(false);
      expect(fieldByName(harness.source, "zebra")).toBeDefined();
      expect(toastMock).toHaveBeenCalledWith({
        variant: "warning",
        message: "Failed to load semantic groups: down",
      });
    });

    it("does not warn about the old org's grouping failure after a switch", async () => {
      let rejectOld!: (error: Error) => void;
      correlation.keyFieldsByOrg.org = new Promise((_, reject) => {
        rejectOld = reject;
      });
      harness = mountSource();
      await flush();
      store.state.selectedOrganization.identifier = "org2";
      await flush();
      rejectOld(new Error("down"));
      await flush();
      expect(toastMock).not.toHaveBeenCalled();
    });

    it("keeps the collapse state per stream", () => {
      harness = mountSource();
      harness.source.toggleGroup("k8s");
      expect(harness.source.collapsedGroups.value.has("k8s")).toBe(true);
      harness.searchObj.data.stream.selectedStream = { label: "other", value: "other" };
      expect(harness.source.collapsedGroups.value.has("k8s")).toBe(false);
      harness.searchObj.data.stream.selectedStream = { label: "default", value: "default" };
      expect(harness.source.collapsedGroups.value.has("k8s")).toBe(true);
    });
  });

  describe("stream picker", () => {
    it("offers the page's stream list and the selected stream", () => {
      harness = mountSource();
      expect(harness.source.streams.value.map((s) => s.value)).toEqual(["default", "other"]);
      expect(harness.source.selectedStreams.value).toEqual(["default"]);
      expect(harness.source.streamType.value).toBe("traces");
    });

    it("routes a stream change through the page's confirm path", () => {
      harness = mountSource();
      harness.source.selectStreams(["other"]);
      expect(harness.onStreamChangeRequest).toHaveBeenCalledWith("other");
    });

    it("ignores picking the stream that is already selected", () => {
      harness = mountSource();
      harness.source.selectStreams(["default"]);
      harness.source.selectStreams([]);
      expect(harness.onStreamChangeRequest).not.toHaveBeenCalled();
    });
  });

  describe("table columns", () => {
    it("adds and removes a column, persists it per stream and rebuilds the table", () => {
      harness = mountSource();
      harness.source.toggleColumn?.(fieldByName(harness.source, "zebra"));
      expect(harness.searchObj.data.stream.selectedFields).toContain("zebra");
      expect(traces.updatedLocalLogFilterField).toHaveBeenCalledWith("traces");
      expect(harness.onColumnsChange).toHaveBeenCalledTimes(1);
      harness.source.toggleColumn?.(fieldByName(harness.source, "zebra"));
      expect(harness.searchObj.data.stream.selectedFields).not.toContain("zebra");
    });

    it("persists under the spans mode when that view is active", () => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "spans";
      harness.source.toggleColumn?.(fieldByName(harness.source, "zebra"));
      expect(traces.updatedLocalLogFilterField).toHaveBeenCalledWith("spans");
    });

    it("puts back the view's default columns from the footer reset", () => {
      harness = mountSource();
      harness.searchObj.data.stream.selectedFields = ["zebra"];
      harness.source.resetColumns?.();
      expect(harness.searchObj.data.stream.selectedFields).toEqual([
        "service_name",
        "operation_name",
        "duration",
        "spans",
        "status",
        "service_latency",
      ]);
      expect(harness.onColumnsChange).toHaveBeenCalledTimes(1);
    });

    it("resets to the spans defaults in the spans view", () => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "spans";
      harness.source.resetColumns?.();
      expect(harness.searchObj.data.stream.selectedFields).toEqual([
        "service_name",
        "operation_name",
        "duration",
        "span_status",
      ]);
      expect(traces.updatedLocalLogFilterField).toHaveBeenCalledWith("spans");
    });
  });

  describe("values requests", () => {
    it("queries the stream with the editor filter minus the field's own condition", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'x and y' AND span_status = 'ERROR'";
      harness.source.openField(fieldByName(harness.source, "span_status"));
      expect(lastRequest()).toMatchObject({
        fields: ["span_status"],
        from: 0,
        size: 10,
        start_time: 100,
        end_time: 200,
        stream_name: "default",
        stream_type: "traces",
      });
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'x and y'`);
      expect(harness.source.expandedFields.value).toEqual(["span_status"]);
    });

    it("does not rewrite a quoted value when removing the other field", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'x and y' AND span_status = '1'";
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE span_status = '1'`);
    });

    it("refuses to open a full-text field until the config allows its values", () => {
      harness = mountSource();
      const body = fieldByName(harness.source, "body");
      harness.source.openField(body);
      expect(harness.source.expandedFields.value).toEqual([]);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      store.state.zoConfig.show_fts_field_values = true;
      harness.source.openField(body);
      expect(harness.source.expandedFields.value).toEqual(["body"]);
      expect(valuesMock.fetchFieldValues).toHaveBeenCalledTimes(1);
    });

    it("never opens a field without values", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "trace_id"));
      expect(harness.source.expandedFields.value).toEqual([]);
    });

    it("pages with from and a cumulative size so load more only shows once a page is full", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.loadMoreValues("zebra");
      expect(lastRequest()).toMatchObject({ from: 10, size: 20 });
      harness.source.loadMoreValues("zebra");
      expect(lastRequest()).toMatchObject({ from: 20, size: 30 });
    });

    it("restarts from the first page with the keyword when the values are searched", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.loadMoreValues("zebra");
      harness.source.searchValues("zebra", "api");
      expect(lastRequest()).toMatchObject({ from: 0, size: 10, keyword: "api" });
      harness.source.loadMoreValues("zebra");
      expect(lastRequest()).toMatchObject({ from: 10, size: 20, keyword: "api" });
    });

    it("pins the time range of an open field until it is refreshed", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.searchObj.data.datetime = { startTime: 300, endTime: 400 };
      harness.source.loadMoreValues("zebra");
      expect(lastRequest()).toMatchObject({ start_time: 100, end_time: 200 });
    });

    it("pins the filter of an open field so load more and value search page through the query it opened with", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.searchObj.data.editorValue = "service_name = 'web' AND span_st";
      harness.source.loadMoreValues("zebra");
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'api'`);
      harness.source.searchValues("zebra", "a");
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'api'`);
      expect(harness.source.valuesRequest(fieldByName(harness.source, "zebra"))).toMatchObject({
        whereClause: "service_name = 'api'",
      });
    });

    it("re-pins the filter when the field is opened again", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.closeField("zebra");
      harness.searchObj.data.editorValue = "service_name = 'web'";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'web'`);
    });

    it("cancels and clears a field when it closes", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.closeField("zebra");
      expect(valuesMock.cancelFieldStream).toHaveBeenLastCalledWith("zebra");
      expect(harness.source.expandedFields.value).toEqual([]);
    });
  });

  describe("span_kind", () => {
    it("shows span kinds as labels", () => {
      harness = mountSource();
      const mapped = harness.source.valueMapper?.(fieldByName(harness.source, "span_kind"), [
        { key: "2", count: 3 },
        { key: "", count: 1 },
        { key: "9", count: 1 },
      ]);
      expect(mapped?.map((value) => value.key)).toEqual(["Server", "Unspecified", "9"]);
    });

    it("leaves other fields' values alone", () => {
      harness = mountSource();
      const values = [{ key: "2", count: 3 }];
      expect(harness.source.valueMapper?.(fieldByName(harness.source, "zebra"), values)).toBe(
        values,
      );
    });

    it("maps a label filter back to its key before the values request", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "span_kind = 'Server'";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      expect(lastSql()).toContain("'2'");
      expect(lastSql()).not.toContain("Server");
    });

    it("pre-checks the label the editor holds", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "span_kind = 'Server'";
      expect(harness.source.activeIncludeValues.value).toEqual({ span_kind: ["Server"] });
    });
  });

  describe("duration", () => {
    it("renders the percentile body instead of a values list", () => {
      harness = mountSource();
      expect(harness.source.expansionOverride?.(fieldByName(harness.source, "duration"))).toBe(
        DurationPercentilesBody,
      );
      expect(harness.source.expansionOverride?.(fieldByName(harness.source, "zebra"))).toBeNull();
    });

    it("sends no values request for duration but describes the percentile query", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "duration >= '1.5ms' AND service_name = 'api'";
      const duration = fieldByName(harness.source, "duration");
      harness.source.openField(duration);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      expect(harness.source.expandedFields.value).toEqual(["duration"]);
      expect(harness.source.valuesRequest(duration)).toEqual({
        streamName: "default",
        streamType: "traces",
        startTime: 100,
        endTime: 200,
        whereClause: "service_name = 'api'",
      });
    });

    it("keeps the percentile query pinned while the editor text changes", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      const duration = fieldByName(harness.source, "duration");
      harness.source.openField(duration);
      harness.searchObj.data.editorValue = "service_name = 'api' AND span_st";
      expect(harness.source.valuesRequest(duration).whereClause).toBe("service_name = 'api'");
      harness.searchObj.data.editorValue = "span_status = 'ERROR'";
      harness.source.closeField("duration");
      harness.source.openField(duration);
      expect(harness.source.valuesRequest(duration).whereClause).toBe("span_status = 'ERROR'");
    });

    it("accepts a unit string and a raw microsecond value in the filter", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "duration >= '1.5ms' AND duration <= 9000";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      expect(lastSql()).toContain("duration >= 1500");
      expect(lastSql()).toContain("duration <= 9000");
    });
  });

  describe("pre-checked values", () => {
    it("reads f='' and a lone IS NULL as exact picks, not the blank row (M3)", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "zebra='' and k8s_ns IS NULL";
      expect(harness.source.activeIncludeValues.value).toEqual({
        zebra: [EMPTY_TEXT_KEY],
        k8s_ns: [NULL_CELL_KEY],
      });
      expect(harness.source.activeExcludeValues.value).toEqual({});
      expect(applyFilterTerm(buildTracesValueFilter("zebra", ["a"], []), "zebra=''")).toBe(
        "zebra='a'",
      );
    });

    it("keeps a cell's exact picks when the field list rewrites the field", () => {
      expect(buildTracesValueFilter("level", [EMPTY_TEXT_KEY, "info"], [])).toBe(
        "(level='' or level='info')",
      );
      expect(buildTracesValueFilter("level", [NULL_CELL_KEY, "info"], [])).toBe(
        "(level is null or level='info')",
      );
      expect(buildTracesValueFilter("level", [NULL_CELL_KEY, MISSING_VALUE_KEY], [])).toBe(
        "(level is null or level = '')",
      );
    });

    it("reads a null-safe exclusion back as an exclusion (Additions 2)", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue =
        "((zebra='a' or zebra is null) and (zebra!='c' or zebra is null))";
      expect(harness.source.activeIncludeValues.value).toEqual({ zebra: ["a", NULL_CELL_KEY] });
      expect(harness.source.activeExcludeValues.value).toEqual({ zebra: ["c"] });
    });

    it.each([[["c"]], [["c", "d"]], [["null"]]])(
      "excluding %j in the Spans tab keeps spans without the field and reads back as those picks only",
      (excluded) => {
        harness = mountSource();
        harness.searchObj.meta.searchMode = "spans";
        harness.source.addValueFilters("zebra", [], excluded);
        const filter = harness.searchObj.data.stream.addToFilter;
        expect(filter).toContain(`(zebra!='${excluded[0]}' or zebra is null)`);
        harness.searchObj.data.editorValue = filter;
        expect(harness.source.activeIncludeValues.value).toEqual({});
        expect(harness.source.activeExcludeValues.value).toEqual({ zebra: excluded });
        expect(applyFilterTerm("zebra='x'", `duration > 5 and ${filter}`)).toBe(
          "duration > 5 and zebra='x'",
        );
        expect(removeFieldCondition(`duration > 5 and ${filter}`, "zebra")).toBe("duration > 5");
      },
    );

    it("excluding in the Traces tab writes != alone, since any span without the field would bring its trace back", () => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "traces";
      harness.source.addValueFilters("zebra", [], ["c"]);
      expect(harness.searchObj.data.stream.addToFilter).toBe("zebra!='c'");
    });

    it("reads =, !=, <>, IS NULL and IS NOT NULL through the editor AST", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue =
        "(service_name = 'a' OR service_name = 'b') AND zebra != 'z' AND k8s_pod <> 'p' AND k8s_ns IS NULL AND body IS NOT NULL";
      expect(harness.source.activeIncludeValues.value).toEqual({
        service_name: ["a", "b"],
        k8s_ns: [NULL_CELL_KEY],
      });
      expect(harness.source.activeExcludeValues.value).toEqual({
        zebra: ["z"],
        k8s_pod: ["p"],
        body: [NULL_CELL_KEY],
      });
    });

    it("has nothing checked for an empty or half-typed filter", () => {
      harness = mountSource();
      expect(harness.source.activeIncludeValues.value).toEqual({});
      harness.searchObj.data.editorValue = "service_name = ";
      expect(harness.source.activeIncludeValues.value).toEqual({});
    });
  });

  describe("refresh after a stream switch", () => {
    const switchStream = (harness: Harness, fields = ["zebra", "duration", "service_name"]) => {
      harness.searchObj.data.stream.selectedStream = { label: "other", value: "other" };
      harness.searchObj.data.stream.selectedStreamFields = buildTracesFieldList(
        fields.map((name) => ({ name, type: "Utf8" })),
        new Set(),
        "_timestamp",
      );
      harness.source.refreshOpenFieldValues();
    };

    it("fetches an open field's values again from the new stream and range", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.loadMoreValues("zebra");
      vi.clearAllMocks();
      harness.searchObj.data.datetime = { startTime: 300, endTime: 400 };
      switchStream(harness);
      expect(valuesMock.cancelFieldStream).toHaveBeenCalledWith("zebra");
      expect(valuesMock.resetFieldValues).toHaveBeenCalledWith("zebra", true);
      expect(valuesMock.fetchFieldValues).toHaveBeenCalledTimes(1);
      expect(lastRequest()).toMatchObject({
        fields: ["zebra"],
        stream_name: "other",
        from: 0,
        start_time: 300,
        end_time: 400,
      });
      expect(harness.source.expandedFields.value).toEqual(["zebra"]);
    });

    it("re-pins an open field's filter from the editor on refresh", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.searchObj.data.editorValue = "service_name = 'web'";
      switchStream(harness);
      expect(lastSql()).toBe(`SELECT * FROM "other" WHERE service_name = 'web'`);
      harness.source.loadMoreValues("zebra");
      expect(lastSql()).toBe(`SELECT * FROM "other" WHERE service_name = 'web'`);
    });

    it("closes an open field the new stream does not have", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "k8s_pod"));
      vi.clearAllMocks();
      switchStream(harness);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      expect(harness.source.expandedFields.value).toEqual([]);
    });

    it("re-pins the range for duration without a values request", () => {
      harness = mountSource();
      const duration = fieldByName(harness.source, "duration");
      harness.source.openField(duration);
      vi.clearAllMocks();
      harness.searchObj.data.datetime = { startTime: 300, endTime: 400 };
      harness.searchObj.data.editorValue = "service_name = 'api'";
      switchStream(harness);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      expect(harness.source.valuesRequest(duration)).toMatchObject({
        streamName: "other",
        startTime: 300,
        endTime: 400,
        whereClause: "service_name = 'api'",
      });
    });

    it("fetches nothing for closed fields or without a stream", () => {
      harness = mountSource();
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.closeField("zebra");
      vi.clearAllMocks();
      switchStream(harness);
      harness.searchObj.data.stream.selectedStream = { label: "", value: "" };
      harness.source.refreshOpenFieldValues();
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
    });
  });

  describe("counts from an earlier run", () => {
    const run = (harness: Harness) => {
      harness.source.noteRun();
      harness.source.markStaleFields();
    };
    const statusOf = (name: string) =>
      harness.source.valuesStatus!(fieldByName(harness.source, name));
    const settle = async (name: string, errMsg = "") => {
      Object.assign(harness.source.fieldValues.value[name], { isLoading: false, errMsg });
      await flush();
    };
    const openTwo = async () => {
      harness = mountSource();
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.openField(fieldByName(harness.source, "k8s_pod"));
      harness.source.fieldValues.value.zebra.isLoading = false;
      harness.source.fieldValues.value.k8s_pod.isLoading = false;
      await nextTick();
      vi.clearAllMocks();
    };

    it("sends no field request on an edit or a run, and marks each open field after the run", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      harness.searchObj.meta.scope = "root";
      expect(statusOf("zebra")).toBeNull();
      run(harness);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      expect(statusOf("zebra")).toBe("stale");
      expect(statusOf("k8s_pod")).toBe("stale");
    });

    it("reads a field opened after an unrun edit for that edit, and marks no open field", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      harness.source.markStaleFields();
      expect(statusOf("zebra")).toBeNull();
      harness.source.openField(fieldByName(harness.source, "span_status"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'api'`);
      expect(statusOf("span_status")).toBeNull();
    });

    it("leaves a field alone when only its own condition changed", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "zebra = 'a'";
      run(harness);
      expect(statusOf("zebra")).toBeNull();
      expect(statusOf("k8s_pod")).toBe("stale");
    });

    it("marks a Scope change alone", async () => {
      await openTwo();
      harness.searchObj.meta.searchMode = "spans";
      harness.searchObj.data.stream.hasParentColumn = true;
      harness.searchObj.meta.scope = "entrypoint";
      run(harness);
      expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
      expect(statusOf("zebra")).toBe("stale");
    });

    it("treats an auto re-run of the same relative period as the same query", async () => {
      harness = mountSource();
      Object.assign(harness.searchObj.data.datetime, {
        type: "relative",
        relativeTimePeriod: "1h",
      });
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      await settle("zebra");
      Object.assign(harness.searchObj.data.datetime, { startTime: 500, endTime: 600 });
      run(harness);
      expect(statusOf("zebra")).toBeNull();
      Object.assign(harness.searchObj.data.datetime, { relativeTimePeriod: "6h" });
      run(harness);
      expect(statusOf("zebra")).toBe("stale");
    });

    it("marks an absolute range change, and not a run that changed nothing", async () => {
      await openTwo();
      run(harness);
      expect(statusOf("zebra")).toBeNull();
      harness.searchObj.data.datetime = { startTime: 300, endTime: 400 };
      run(harness);
      expect(statusOf("zebra")).toBe("stale");
    });

    it("recounts only the clicked field, once, for the page's query and range, though not run", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.searchObj.data.editorValue = "service_name = 'not run'";
      harness.searchObj.data.datetime = { startTime: 300, endTime: 400 };
      harness.source.refreshValues!("zebra");
      expect(valuesMock.fetchFieldValues).toHaveBeenCalledTimes(1);
      expect(lastRequest()).toMatchObject({ fields: ["zebra"], start_time: 300, end_time: 400 });
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE service_name = 'not run'`);
      expect(statusOf("zebra")).toBe("refreshing");
      expect(statusOf("k8s_pod")).toBe("stale");
      await settle("zebra");
      expect(statusOf("zebra")).toBeNull();
      expect(statusOf("k8s_pod")).toBe("stale");
    });

    it("keeps a failed recount's old counts, query and mark until a run matches them", async () => {
      await openTwo();
      const old = [{ key: "a", count: 3 }];
      harness.source.fieldValues.value.zebra.values = old;
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.source.refreshValues!("zebra");
      await settle("zebra", "Failed to fetch field values");
      expect(statusOf("zebra")).toBe("failed");
      expect(harness.source.fieldValues.value.zebra.values).toEqual(old);
      harness.source.loadMoreValues("zebra");
      expect(lastSql()).toBe(`SELECT * FROM "default"`);
      run(harness);
      expect(statusOf("zebra")).toBe("failed");
      harness.searchObj.data.editorValue = "";
      run(harness);
      expect(statusOf("zebra")).toBeNull();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      expect(statusOf("zebra")).toBe("stale");
      harness.source.refreshValues!("zebra");
      expect(statusOf("zebra")).toBe("refreshing");
      await settle("zebra");
      expect(statusOf("zebra")).toBeNull();
    });

    it("leaves the fields alone when a run changed only how the filter is written", async () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name='api' and k8s_ns='1'";
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      await settle("zebra");
      for (const same of [
        "service_name = 'api'   AND k8s_ns = '1'",
        "(service_name='api' and k8s_ns='1')",
        "(service_name='api' and k8s_ns='1') and zebra='a'",
      ]) {
        harness.searchObj.data.editorValue = same;
        run(harness);
        expect(statusOf("zebra")).toBeNull();
      }
    });

    it("tells two filters apart by the text of a value", async () => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name='a  b'";
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      await settle("zebra");
      harness.searchObj.data.editorValue = "service_name='a b'";
      run(harness);
      expect(statusOf("zebra")).toBe("stale");
    });

    it.each([
      ["SQL mode turned on for the same search", `WHERE service_name = 'api'`, null],
      ["ORDER BY and LIMIT", `WHERE service_name = 'api' ORDER BY duration LIMIT 5`, null],
      ["another condition", `WHERE service_name = 'web'`, "stale"],
    ])("reads %s as %#", async (_label, tail, expected) => {
      harness = mountSource();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      await settle("zebra");
      harness.searchObj.meta.sqlMode = true;
      harness.searchObj.data.editorValue = `SELECT * FROM "default" ${tail}`;
      run(harness);
      expect(statusOf("zebra")).toBe(expected);
    });

    it("marks a calendar range once its start moves on, not while its end does", async () => {
      harness = mountSource();
      const datetime = harness.searchObj.data.datetime;
      Object.assign(datetime, { type: "relative", relativeTimePeriod: "calendar:day:0" });
      run(harness);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      await settle("zebra");
      Object.assign(datetime, { startTime: 100, endTime: 300 });
      run(harness);
      expect(statusOf("zebra")).toBeNull();
      Object.assign(datetime, { startTime: 250, endTime: 300 });
      run(harness);
      expect(statusOf("zebra")).toBe("stale");
    });

    it("lets a refresh finish when a run starts, and marks its counts for another query", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.source.refreshValues!("zebra");
      harness.searchObj.data.editorValue = "service_name = 'web'";
      valuesMock.cancelFieldStream.mockClear();
      run(harness);
      expect(valuesMock.cancelFieldStream).not.toHaveBeenCalled();
      expect(statusOf("zebra")).toBe("refreshing");
      const fresh = [{ key: "b", count: 7 }];
      harness.source.fieldValues.value.zebra.values = fresh;
      await settle("zebra");
      expect(statusOf("zebra")).toBe("stale");
      expect(harness.source.fieldValues.value.zebra.values).toEqual(fresh);
    });

    it("puts the old counts, request and search text back when a refresh fails after a run", async () => {
      await openTwo();
      const old = [{ key: "a", count: 3 }];
      harness.source.searchValues("zebra", "ze");
      Object.assign(harness.source.fieldValues.value.zebra, { isLoading: false, values: old });
      await nextTick();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.source.refreshValues!("zebra");
      harness.source.searchValues("zebra", "other");
      run(harness);
      expect(harness.source.valueSearchTerm!(fieldByName(harness.source, "zebra"))).toBe("other");
      await settle("zebra", "boom");
      expect(statusOf("zebra")).toBe("failed");
      expect(harness.source.fieldValues.value.zebra.values).toEqual(old);
      expect(harness.source.valueSearchTerm!(fieldByName(harness.source, "zebra"))).toBe("ze");
      harness.source.loadMoreValues("zebra");
      expect(lastSql()).toBe(`SELECT * FROM "default"`);
      expect(lastRequest().keyword).toBe("ze");
    });

    it("offers a failed first load again", async () => {
      await openTwo();
      harness.source.openField(fieldByName(harness.source, "service_name"));
      await settle("service_name", "boom");
      expect(statusOf("service_name")).toBe("failed");
      harness.source.refreshValues!("service_name");
      expect(statusOf("service_name")).toBe("refreshing");
      await settle("service_name");
      expect(statusOf("service_name")).toBeNull();
    });

    describe("started by hand", () => {
      const runByHand = () => {
        harness.source.noteRun({ manual: true });
        harness.source.landRun();
        harness.source.markStaleFields();
      };

      it("marks every open field though nothing changed, and auto runs keep the mark", async () => {
        await openTwo();
        runByHand();
        expect(statusOf("zebra")).toBe("stale");
        expect(statusOf("k8s_pod")).toBe("stale");
        run(harness);
        expect(statusOf("zebra")).toBe("stale");
      });

      it("leaves a field refreshed or opened after it alone on a later auto run", async () => {
        await openTwo();
        runByHand();
        harness.source.refreshValues!("zebra");
        await settle("zebra");
        harness.source.openField(fieldByName(harness.source, "service_name"));
        await settle("service_name");
        run(harness);
        expect(statusOf("zebra")).toBeNull();
        expect(statusOf("service_name")).toBeNull();
        expect(statusOf("k8s_pod")).toBe("stale");
      });

      it("marks nothing until a run after it lands, even an auto run that replaced it", async () => {
        await openTwo();
        harness.source.noteRun({ manual: true });
        harness.source.markStaleFields();
        expect(statusOf("zebra")).toBeNull();
        harness.source.noteRun();
        harness.source.landRun();
        harness.source.markStaleFields();
        expect(statusOf("zebra")).toBe("stale");
      });

      it("marks only the fields counted before it started", async () => {
        await openTwo();
        harness.source.openField(fieldByName(harness.source, "zebra"));
        harness.source.noteRun({ manual: true });
        harness.source.openField(fieldByName(harness.source, "service_name"));
        harness.source.landRun();
        harness.source.markStaleFields();
        await settle("zebra");
        await settle("service_name");
        expect(statusOf("zebra")).toBe("stale");
        expect(statusOf("service_name")).toBeNull();
      });

      it.each([
        ["leaves a field refreshed while it loads", "", null],
        ["marks a field refreshed for another query while it loads", "k8s_ns = '1'", "stale"],
      ])("%s", async (_label, edited, expected) => {
        await openTwo();
        runByHand();
        harness.source.noteRun({ manual: true });
        harness.searchObj.data.editorValue = edited;
        harness.source.refreshValues!("zebra");
        await settle("zebra");
        expect(statusOf("zebra")).toBeNull();
        harness.source.landRun();
        harness.source.markStaleFields();
        expect(statusOf("zebra")).toBe(expected);
      });

      it.each(["zebra", "duration"])(
        "refreshes %s for an edit not yet run, unmarked until a run of another query or by hand",
        async (name) => {
          await openTwo();
          harness.source.openField(fieldByName(harness.source, name));
          const settleField = async () => {
            if (name !== "duration") return settle(name);
            const state = { hasValues: true, errMsg: "" };
            harness.source.onExpansionLoad!(name, { ...state, isLoading: true });
            await flush();
            harness.source.onExpansionLoad!(name, { ...state, isLoading: false });
            await flush();
          };
          await settleField();
          runByHand();
          expect(statusOf(name)).toBe("stale");
          harness.searchObj.data.editorValue = "service_name = 'web'";
          harness.source.refreshValues!(name);
          expect(harness.source.valuesRequest(fieldByName(harness.source, name)).whereClause).toBe(
            "service_name = 'web'",
          );
          await settleField();
          expect(statusOf(name)).toBeNull();
          // Loading another page of rows settles like a run but asks no new query.
          harness.source.markStaleFields();
          expect(statusOf(name)).toBeNull();
          run(harness);
          expect(statusOf(name)).toBeNull();
          harness.searchObj.data.editorValue = "service_name = 'api'";
          run(harness);
          expect(statusOf(name)).toBe("stale");
          harness.source.refreshValues!(name);
          await settleField();
          expect(statusOf(name)).toBeNull();
          runByHand();
          expect(statusOf(name)).toBe("stale");
        },
      );

      it("lets a refresh finish when run again, and marks it as counted before that run", async () => {
        await openTwo();
        runByHand();
        harness.source.refreshValues!("zebra");
        runByHand();
        expect(statusOf("zebra")).toBe("refreshing");
        await settle("zebra");
        expect(statusOf("zebra")).toBe("stale");
      });
    });

    describe("of duration", () => {
      const duration = () => fieldByName(harness.source, "duration");
      const request = () => harness.source.valuesRequest(duration());
      const report = async (isLoading: boolean, errMsg = "") => {
        harness.source.onExpansionLoad!("duration", { isLoading, hasValues: !isLoading, errMsg });
        await flush();
      };
      beforeEach(async () => {
        harness = mountSource();
        run(harness);
        harness.source.openField(duration());
        await report(true);
        expect(statusOf("duration")).toBeNull();
        await report(false);
        harness.searchObj.data.editorValue = "service_name = 'api'";
        run(harness);
      });

      it("marks it, and leaves the request it was counted with until the refresh", () => {
        expect(statusOf("duration")).toBe("stale");
        expect(request().whereClause).toBe("");
        harness.source.refreshValues!("duration");
        expect(valuesMock.fetchFieldValues).not.toHaveBeenCalled();
        expect(request().whereClause).toBe("service_name = 'api'");
        expect(statusOf("duration")).toBe("refreshing");
      });

      it("clears once the new percentiles land", async () => {
        harness.source.refreshValues!("duration");
        await report(true);
        expect(statusOf("duration")).toBe("refreshing");
        await report(false);
        expect(statusOf("duration")).toBeNull();
      });

      it("goes back to the old request when the refresh fails, not when a run starts", async () => {
        const old = request();
        harness.source.refreshValues!("duration");
        await report(false, "boom");
        expect(statusOf("duration")).toBe("failed");
        expect(request()).toEqual(old);
        harness.source.refreshValues!("duration");
        expect(statusOf("duration")).toBe("refreshing");
        const asked = request();
        harness.source.noteRun({ manual: true });
        expect(statusOf("duration")).toBe("refreshing");
        expect(request()).toEqual(asked);
      });

      it("keeps old numbers marked when they load again after a failed refresh", async () => {
        harness.source.refreshValues!("duration");
        await report(false, "boom");
        expect(statusOf("duration")).toBe("failed");
        await report(true);
        await report(false);
        expect(statusOf("duration")).toBe("stale");
      });

      it("drops the mark when the numbers loaded again match a run made meanwhile", async () => {
        await report(true);
        harness.searchObj.data.editorValue = "";
        run(harness);
        await report(false);
        expect(statusOf("duration")).toBeNull();
      });

      it("asks a failed first load again with a request told apart from the failed one", async () => {
        harness.source.closeField("duration");
        harness.source.openField(duration());
        await report(true);
        await report(false, "boom");
        const failed = request();
        expect(statusOf("duration")).toBe("failed");
        harness.source.refreshValues!("duration");
        expect(statusOf("duration")).toBe("refreshing");
        expect(request()).not.toEqual(failed);
      });
    });

    it("opens a closed field for a Scope not yet run, with no mark", async () => {
      await openTwo();
      harness.searchObj.meta.searchMode = "spans";
      harness.searchObj.data.stream.hasParentColumn = true;
      harness.searchObj.meta.scope = "entrypoint";
      harness.source.closeField("zebra");
      harness.source.openField(fieldByName(harness.source, "zebra"));
      expect(lastSql()).toContain("CAST(span_kind AS VARCHAR) IN ('2','5')");
      expect(statusOf("zebra")).toBeNull();
    });

    it("clears the mark when a stream switch refetches the open fields", async () => {
      await openTwo();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run(harness);
      harness.searchObj.data.stream.selectedStream = { label: "other", value: "other" };
      harness.source.refreshOpenFieldValues();
      expect(statusOf("zebra")).toBeNull();
      harness.source.markStaleFields();
      expect(statusOf("zebra")).toBeNull();
    });
  });

  describe("intents", () => {
    it("writes a filter expression to the page", () => {
      harness = mountSource();
      harness.source.addFilter("zebra=''");
      expect(harness.searchObj.data.stream.addToFilter).toBe("zebra=''");
    });

    it("joins included values with or and excluded values with and", () => {
      harness = mountSource();
      harness.source.addValueFilters("zebra", ["a", "o'neil"], []);
      expect(harness.searchObj.data.stream.addToFilter).toBe("(zebra='a' or zebra='o''neil')");
      harness.source.addValueFilters("zebra", [], ["a", "b"]);
      expect(harness.searchObj.data.stream.addToFilter).toBe("(zebra!='a' and zebra!='b')");
      harness.source.addValueFilters("zebra", ["a"], []);
      expect(harness.searchObj.data.stream.addToFilter).toBe("zebra='a'");
      harness.source.addValueFilters("zebra", ["a"], ["b"]);
      expect(harness.searchObj.data.stream.addToFilter).toBe("(zebra='a' and zebra!='b')");
    });

    it("quotes a field name that is an SQL word or not a plain name", () => {
      harness = mountSource();
      harness.source.addValueFilters("order", ["o2"], []);
      expect(harness.searchObj.data.stream.addToFilter).toBe(`"order"='o2'`);
      harness.source.addValueFilters("9abc", [MISSING_VALUE_KEY], ["c"]);
      expect(harness.searchObj.data.stream.addToFilter).toBe(
        `(("9abc" is null or "9abc" = '') and ("9abc"!='c' or "9abc" is null))`,
      );
      harness.source.addFilter("order=''");
      expect(harness.searchObj.data.stream.addToFilter).toBe(`"order"=''`);
    });

    it("asks the page to drop a field's conditions when every value is unchecked", () => {
      harness = mountSource();
      harness.source.removeFieldFilter("zebra");
      expect(harness.searchObj.data.stream.removeFilterField).toBe("zebra");
    });
  });

  describe("SQL mode", () => {
    const sqlSource = (sql: string) => {
      harness = mountSource();
      harness.searchObj.meta.sqlMode = true;
      harness.searchObj.data.editorValue = sql;
      return harness;
    };

    it("reads the stream without its alias, as the values API reads the stream itself", () => {
      sqlSource(`SELECT * FROM "default" d WHERE d.k8s_ns = '1' ORDER BY d.start_time`);
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE k8s_ns = '1'`);
    });

    it("drops the opened field's own condition when it is written with the alias", () => {
      sqlSource(
        `SELECT * FROM "default" d WHERE d.k8s_ns = '1' AND "d"."service_name" = 'a' AND (d.k8s_ns = '2' OR d.k8s_ns = '3')`,
      );
      harness.source.openField(fieldByName(harness.source, "k8s_ns"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE "service_name" = 'a'`);
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(
        `SELECT * FROM "default" WHERE k8s_ns = '1' AND (k8s_ns = '2' OR k8s_ns = '3')`,
      );
    });

    it("drops the IN list a value tick wrote for the opened field, so its other values still show", () => {
      sqlSource(
        `SELECT * FROM "default" WHERE a = 1 AND service_name IN ('x','y') AND service_name IS NOT NULL`,
      );
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE a = 1`);
    });

    it("reads the stream alone for a CTE or a JOIN, and for the duration percentiles of a CTE", () => {
      sqlSource(
        `WITH slow AS (SELECT * FROM "default" WHERE duration > 5) SELECT * FROM slow WHERE k8s_ns = '1' ORDER BY start_time`,
      );
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default"`);
      const duration = fieldByName(harness.source, "duration");
      harness.source.openField(duration);
      expect(harness.source.valuesRequest(duration).whereClause).toBe("");
      harness.wrapper.unmount();
      sqlSource(
        `SELECT a.trace_id FROM "default" a JOIN "default" b ON a.trace_id = b.trace_id WHERE k8s_ns = '1'`,
      );
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default"`);
    });

    it("hands the ticked values to the search bar, which owns the condition it writes", () => {
      sqlSource(`SELECT * FROM "default"`);
      harness.source.addValueFilters("service_name", ["api", "o'k"], []);
      expect(harness.searchObj.data.stream.sqlFieldFilter).toEqual({
        field: "service_name",
        values: ["api", "o'k"],
        exclude: false,
      });
      harness.source.addValueFilters("service_name", [], ["a"]);
      expect(harness.searchObj.data.stream.sqlFieldFilter).toEqual({
        field: "service_name",
        values: ["a"],
        exclude: true,
      });
      expect(harness.searchObj.data.stream.addToFilter).toBe("");
    });

    it("says the counts cover the whole stream when the values request cannot apply the filter", () => {
      const caption = () =>
        harness.source.valuesCaption?.(fieldByName(harness.source, "service_name"));
      const spans = "Counts are spans with this value, in the current range";
      const whole = "Counts ignore your filters and cover the whole stream in the current range";
      sqlSource(`SELECT * FROM "default" WHERE k8s_ns = '1'`);
      expect(caption()?.text).toBe(spans);
      for (const sql of [
        `SELECT a.trace_id FROM "default" a JOIN "default" b ON a.trace_id = b.trace_id`,
        `WITH s AS (SELECT * FROM "default") SELECT * FROM s`,
        `SELECT * FROM (SELECT * FROM "default" WHERE k8s_ns = '1') t WHERE service_name = 'a'`,
        `SELECT * FROM "default" WHERE trace_id IN (SELECT trace_id FROM "default" WHERE k8s_ns = '1')`,
      ]) {
        harness.searchObj.data.editorValue = sql;
        expect(caption()?.text, sql).toBe(whole);
      }
      harness.searchObj.meta.sqlMode = false;
      harness.searchObj.data.editorValue = `trace_id IN (SELECT trace_id FROM "default")`;
      expect(caption()?.text).toBe(whole);
      harness.searchObj.data.editorValue = "k8s_ns = '1'";
      expect(caption()?.text).toBe(spans);
    });

    it("tells the panel each time the search bar refuses a tick", () => {
      sqlSource(`SELECT * FROM "default" a JOIN "default" b ON a.trace_id = b.trace_id`);
      expect(harness.source.refusedPicks?.value).toBe(0);
      harness.searchObj.data.stream.refusedSqlPicks += 1;
      expect(harness.source.refusedPicks?.value).toBe(1);
    });

    it("ticks values only from the conditions the panel wrote into the SQL", () => {
      sqlSource(
        `SELECT * FROM "default" WHERE service_name = 'typed' AND zebra IN ('a','b') AND k8s_ns IS NOT NULL`,
      );
      harness.searchObj.data.stream.sqlFieldConditions = {
        zebra: { text: "zebra IN ('a','b')", values: ["a", "b"], exclude: false },
        k8s_ns: { text: "k8s_ns IS NOT NULL", values: ["null"], exclude: true },
        gone: { text: "gone = 'x'", values: ["x"], exclude: false },
      };
      expect(harness.source.activeIncludeValues.value).toEqual({ zebra: ["a", "b"] });
      expect(harness.source.activeExcludeValues.value).toEqual({ k8s_ns: ["null"] });
    });

    it("blocks the add-filter actions only while the query is typed SQL", () => {
      harness = mountSource();
      expect(harness.source.filterBlockedReason?.value).toBeNull();
      harness.searchObj.meta.sqlMode = true;
      expect(harness.source.filterBlockedReason?.value).toBe(
        "In SQL mode, put the condition in your WHERE clause",
      );
    });
  });

  describe("fields stored in _all", () => {
    it("pre-checks a value filtered through json_get_*(_all, 'field') under the field's name", () => {
      harness = mountSource();
      harness.searchObj.data.editorValue =
        "json_get_str(_all, 'http_route') = '/a' AND json_get_int(other, 'x') = '1'";
      expect(harness.source.activeIncludeValues.value).toEqual({ http_route: ["/a"] });
    });
  });

  describe("Spans view scope", () => {
    const ENTRY =
      "(CAST(span_kind AS VARCHAR) IN ('2','5') OR (reference_parent_span_id IS NULL OR reference_parent_span_id = ''))";

    const scoped = (filter: string) => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "spans";
      harness.searchObj.meta.scope = "entrypoint";
      harness.searchObj.data.stream.hasParentColumn = true;
      harness.searchObj.data.editorValue = filter;
    };

    it("adds the scope after the span_kind rewrite and the opened field's removal", () => {
      scoped("span_kind = 'Server' AND service_name = 'a'");
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE (span_kind = '2') AND ${ENTRY}`);
      harness.source.openField(fieldByName(harness.source, "span_kind"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE (service_name = 'a') AND ${ENTRY}`);
    });

    it("is the scope alone for an empty filter, and reaches the duration percentiles", () => {
      scoped("");
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE ${ENTRY}`);
      const duration = fieldByName(harness.source, "duration");
      harness.source.openField(duration);
      expect(harness.source.valuesRequest(duration).whereClause).toBe(ENTRY);
    });

    it("adds no scope in the Traces view or in SQL mode", () => {
      scoped("span_kind = 'Server' AND service_name = 'a'");
      harness.searchObj.meta.searchMode = "traces";
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE span_kind = '2'`);
      harness.searchObj.meta.searchMode = "spans";
      harness.searchObj.meta.sqlMode = true;
      harness.searchObj.data.editorValue = `SELECT * FROM "default" WHERE a = 1`;
      harness.source.openField(fieldByName(harness.source, "service_name"));
      expect(lastSql()).toBe(`SELECT * FROM "default" WHERE a = 1`);
    });
  });

  describe("Group by", () => {
    it("is offered on schema fields in the Spans view, not on headers, the timestamp, SQL mode or the Traces view", () => {
      harness = mountSource();
      const offered = (field: Partial<PanelField>) =>
        harness.source.groupByOffered?.({ ...fieldByName(harness.source, "zebra"), ...field });
      expect(offered({})).toBe(false);
      harness.searchObj.meta.searchMode = "spans";
      expect(offered({})).toBe(true);
      expect(offered({ isGroup: true })).toBe(false);
      expect(offered({ name: "_timestamp" })).toBe(false);
      harness.searchObj.meta.sqlMode = true;
      expect(offered({})).toBe(false);
    });

    it("is not offered on internal fields, but is on IDs and times", () => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "spans";
      const offered = (name: string) =>
        harness.source.groupByOffered?.({ ...fieldByName(harness.source, "zebra"), name });
      expect(offered("_all")).toBe(false);
      expect(offered("_o2_ingest_ts")).toBe(false);
      expect(offered("trace_id")).toBe(true);
      expect(offered("start_time")).toBe(true);
    });

    it("is not offered on a field stored only in the _all column", () => {
      harness = mountSource();
      harness.searchObj.meta.searchMode = "spans";
      harness.searchObj.data.stream.fieldsInAll = { zebra: "Utf8" };
      const offered = (name: string) =>
        harness.source.groupByOffered?.(fieldByName(harness.source, name));
      expect(offered("zebra")).toBe(false);
      expect(offered("service_name")).toBe(true);
    });

    it("asks the page to group by a field, but not by the one already grouped", () => {
      harness = mountSource();
      harness.searchObj.meta.groupBy = "service_name";
      expect(harness.source.groupedField?.value).toBe("service_name");
      harness.source.groupBy?.("service_name");
      expect(harness.onGroupByChange).not.toHaveBeenCalled();
      harness.source.groupBy?.("zebra");
      expect(harness.onGroupByChange).toHaveBeenCalledWith("zebra");
    });
  });

  describe("in the panel", () => {
    const CAPABILITIES: FieldPanelCapabilities = {
      streamPicker: "single",
      values: true,
      drag: false,
      actions: ["add-filter", "toggle-column"],
      footerToggles: [],
      highlightColumns: true,
    };

    it("offers value checkboxes on the grouped fields and writes the clicked value as a filter", async () => {
      harness = mountSource();
      await flush();
      expect(fieldByName(harness.source, "zebra").streams).toEqual([]);
      harness.source.openField(fieldByName(harness.source, "zebra"));
      harness.source.fieldValues.value.zebra = {
        values: [{ key: "a", count: 2 }],
        isLoading: false,
        hasMore: false,
        errMsg: "",
      };
      const panel = mount(StreamFieldPanel, {
        props: { capabilities: CAPABILITIES, source: harness.source },
        global: { plugins: [store] },
      });
      await flush();
      const checkboxes = panel.findAll(
        '[data-test="o-field-list-expansion-zebra"] [role="checkbox"]',
      );
      expect(checkboxes).toHaveLength(1);
      await checkboxes[0].trigger("click");
      expect(harness.searchObj.data.stream.addToFilter).toBe("zebra='a'");
      panel.unmount();
    });
  });
});

describe("buildTracesValueFilter", () => {
  it("returns an empty string for no values", () => {
    expect(buildTracesValueFilter("f", [], [])).toBe("");
  });

  it("matches the missing-value row against null and, on a string field, the empty string too", () => {
    expect(buildTracesValueFilter("f", [MISSING_VALUE_KEY], [], "Utf8")).toBe(
      "(f is null or f = '')",
    );
    expect(buildTracesValueFilter("f", [], [MISSING_VALUE_KEY], "Utf8")).toBe(
      "(f is not null and f != '')",
    );
    expect(buildTracesValueFilter("f", [MISSING_VALUE_KEY], [], "Int64")).toBe("f is null");
    expect(buildTracesValueFilter("f", [], [MISSING_VALUE_KEY], "Int64")).toBe("f is not null");
    expect(buildTracesValueFilter("f", [], [""])).toBe("f!=''");
  });

  it("ANDs the excluded values onto the included ones", () => {
    expect(buildTracesValueFilter("f", ["a", "b"], ["c"])).toBe("((f='a' or f='b') and f!='c')");
  });

  it("lets null rows through each exclusion only when null is included (Additions 2)", () => {
    expect(buildTracesValueFilter("f", ["a", MISSING_VALUE_KEY], ["c"], "Int64")).toBe(
      "((f='a' or f is null) and (f!='c' or f is null))",
    );
    expect(buildTracesValueFilter("f", [MISSING_VALUE_KEY], ["c"], "Int64")).toBe(
      "(f is null and (f!='c' or f is null))",
    );
    expect(buildTracesValueFilter("f", [MISSING_VALUE_KEY], [], "Int64")).toBe("f is null");
    expect(buildTracesValueFilter("f", [], ["c"])).toBe("f!='c'");
    expect(buildTracesValueFilter("f", [], [""], "Int64", true)).toBe("f is not null");
    expect(buildTracesValueFilter("f", [], ["c", MISSING_VALUE_KEY], "Int64", true)).toBe(
      "(f!='c' and f is not null)",
    );
  });
  it("filters the text null as an ordinary value, not as a missing one", () => {
    expect(applyFilterTerm(buildTracesValueFilter("f", ["null"], []), "")).toBe("f='null'");
    expect(applyFilterTerm(buildTracesValueFilter("f", [], ["null"]), "")).toBe("f!='null'");
  });
});

describe("mapSpanKindValues", () => {
  it("maps every known kind and keeps the count", () => {
    expect(mapSpanKindValues([{ key: "0", count: 1 }])).toEqual([{ key: "Unspecified", count: 1 }]);
  });
});

const settleStream = (count: number | "fail") => {
  realStream.inFlight.splice(0).forEach(({ payload, handlers }) => {
    if (count === "fail") {
      handlers.error(payload, new Error("boom"));
      return;
    }
    const values = Array.from({ length: count }, (_, i) => ({
      zo_sql_key: `v${i}`,
      zo_sql_num: 100 - i,
    }));
    handlers.data(payload, {
      type: "search_response_hits",
      content: { results: { hits: [{ values }] } },
    });
    handlers.complete(payload, payload.traceId);
  });
};
const sentPage = () => {
  const { size, from } = realStream.sent.at(-1) as { size: number; from?: number };
  return { size, from };
};

describe("through the real values stream", () => {
  let harness: Harness;
  let panel: VueWrapper | undefined;
  const run = () => {
    harness.source.noteRun();
    harness.source.markStaleFields();
  };
  const answer = (hit: Record<string, unknown>, end = true) =>
    (end ? realStream.inFlight.splice(0) : realStream.inFlight).forEach(({ payload, handlers }) => {
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [hit] } },
      });
      if (end) handlers.complete(payload, payload.traceId);
    });
  const value = (key: string) => ({ values: [{ zo_sql_key: key, zo_sql_num: 1 }] });

  beforeEach(() => {
    realStream.on = true;
    realStream.sent.length = 0;
    realStream.inFlight.length = 0;
    parser.instance = new Parser();
    correlation.keyFieldsByOrg = { org: Promise.resolve({ traces: { fields: [], groups: [] } }) };
    harness = mountSource();
    run();
  });

  afterEach(() => {
    panel?.unmount();
    panel = undefined;
    harness.wrapper.unmount();
    realStream.on = false;
  });

  describe("clearing a value search", () => {
    const keys = () => harness.source.fieldValues.value.zebra.values.map(({ key }) => key);
    const clearAsksForAll = async () => {
      harness.source.searchValues("zebra", "ab");
      answer(value("ab"));
      harness.source.searchValues("zebra", "");
      expect(realStream.inFlight).toHaveLength(1);
      expect(realStream.sent.at(-1)?.keyword).toBeFalsy();
      answer(value("all"));
      await flush();
      expect(keys()).toEqual(["all"]);
    };
    beforeEach(async () => {
      harness.source.openField(fieldByName(harness.source, "zebra"));
      answer(value("first"));
      harness.source.searchValues("zebra", "a");
      answer(value("a"));
      await flush();
    });

    it("fetches the full list after a refresh of the filtered one", async () => {
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run();
      harness.source.refreshValues!("zebra");
      answer(value("a"));
      await flush();
      await clearAsksForAll();
    });

    it("fetches the full list after a stream switch", async () => {
      harness.searchObj.data.stream.selectedStream = { label: "other", value: "other" };
      harness.source.refreshOpenFieldValues();
      answer(value("a"));
      await flush();
      await clearAsksForAll();
    });
  });

  describe("duration in the panel", () => {
    const P50 = '[data-test="field-panel-duration-p50"]';
    const SPINNER = '[data-test="field-panel-row-values-updating-duration"]';
    const REFRESH = '[data-test="field-panel-row-refresh-values-duration"]';
    const STALE = "Counts are from an earlier run. Refresh counts";
    const FAILED = "Couldn't update counts. Retry";
    const fail = () =>
      realStream.inFlight
        .splice(0)
        .forEach(({ payload, handlers }) => handlers.error(payload, new Error("boom")));
    const mountPanel = async () => {
      panel = mount(StreamFieldPanel, {
        props: {
          capabilities: {
            streamPicker: "single",
            values: true,
            drag: false,
            actions: [],
            footerToggles: [],
            highlightColumns: true,
          },
          source: harness.source,
        },
        global: { plugins: [store] },
      });
      await flush();
    };
    beforeEach(async () => {
      harness.source.openField(fieldByName(harness.source, "duration"));
      await mountPanel();
      expect(realStream.inFlight).toHaveLength(1);
    });

    it("shows it is still counting once a first load paints a part", async () => {
      expect(panel!.find(SPINNER).exists()).toBe(false);
      answer({ p50: 1000 }, false);
      await flush();
      expect(panel!.find(P50).exists()).toBe(true);
      expect(panel!.find(SPINNER).exists()).toBe(true);
      answer({ p50: 2000 });
      await flush();
      expect(panel!.find(SPINNER).exists()).toBe(false);
      expect(panel!.find(REFRESH).exists()).toBe(false);
    });

    it("fails and offers the refresh when the load after a stream switch fails", async () => {
      answer({ p50: 1000 });
      await flush();
      harness.searchObj.data.stream.selectedStream = { label: "other", value: "other" };
      await flush();
      expect(realStream.inFlight).toHaveLength(1);
      harness.source.refreshOpenFieldValues();
      await flush();
      fail();
      await flush();
      expect(panel!.find(REFRESH).attributes("aria-label")).toBe(FAILED);
    });

    it("keeps the mark on old numbers when the row comes back after a failed refresh", async () => {
      answer({ p50: 1000 });
      await flush();
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run();
      await flush();
      await panel!.find(REFRESH).trigger("click");
      await flush();
      fail();
      await flush();
      expect(panel!.find(REFRESH).attributes("aria-label")).toBe(FAILED);
      panel!.unmount();
      await mountPanel();
      answer({ p50: 1000 });
      await flush();
      expect(panel!.find(P50).exists()).toBe(true);
      expect(panel!.find(REFRESH).attributes("aria-label")).toBe(STALE);
    });

    it("lets a retried first load finish when a run starts, and marks it for that run", async () => {
      fail();
      await flush();
      await panel!.find(REFRESH).trigger("click");
      await flush();
      expect(realStream.inFlight).toHaveLength(1);
      harness.searchObj.data.editorValue = "service_name = 'api'";
      run();
      await flush();
      expect(realStream.inFlight).toHaveLength(1);
      expect(realStream.sent).toHaveLength(2);
      expect(panel!.find(SPINNER).exists()).toBe(true);
      answer({ p50: 9000 });
      await flush();
      expect(panel!.find(P50).exists()).toBe(true);
      expect(panel!.find(REFRESH).attributes("aria-label")).toBe(STALE);
      await panel!.find(REFRESH).trigger("click");
      await flush();
      const { sql } = realStream.sent.at(-1)!.query as { sql: string };
      expect(b64DecodeUnicode(sql)).toContain("service_name = 'api'");
      answer({ p50: 3000 });
      await flush();
      expect(panel!.find(REFRESH).exists()).toBe(false);
    });
  });
});

describe("load more after a failed page, through the real values stream (F2)", () => {
  let harness: Harness;

  beforeEach(() => {
    realStream.on = true;
    realStream.sent.length = 0;
    realStream.inFlight.length = 0;
  });

  afterEach(() => {
    harness?.wrapper.unmount();
    realStream.on = false;
  });

  it("asks for the same offset again after a failure, then moves on one page", () => {
    harness = mountSource();
    harness.source.openField(fieldByName(harness.source, "zebra"));
    expect(sentPage()).toEqual({ from: 0, size: 10 });
    settleStream(10);
    harness.source.loadMoreValues("zebra");
    expect(sentPage()).toEqual({ from: 10, size: 20 });
    settleStream("fail");
    harness.source.loadMoreValues("zebra");
    expect(sentPage()).toEqual({ from: 10, size: 20 });
    settleStream(20);
    harness.source.loadMoreValues("zebra");
    expect(sentPage()).toEqual({ from: 20, size: 30 });
  });
});

describe("stripTypedFieldCondition", () => {
  it("drops an OR group holding the field whole, so the other branch does not narrow its counts", () => {
    expect(stripTypedFieldCondition("http_route='/a' OR service_name='api'", "http_route")).toBe(
      "",
    );
    expect(
      stripTypedFieldCondition("t.http_route IN ('/a') AND service_name='api'", "http_route"),
    ).toBe("service_name='api'");
  });
});
