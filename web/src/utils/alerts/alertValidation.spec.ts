// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));
const streamed = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({ fetchQueryDataWithHttpStream: streamed }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/utils/query/sqlDiagnostics", () => ({
  rangesFromServerError: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/services/alerts", () => ({
  default: { create_by_alert_id: vi.fn(), update_by_alert_id: vi.fn() },
}));

import { cloneDeep } from "lodash-es";
import searchService from "@/services/search";
import alertsService from "@/services/alerts";
import { prepareAndSaveAlert } from "./alertPayload";
import {
  saveAlertJson,
  validateSqlQuery,
  type AlertFormData,
  type JsonValidationContext,
  type ValidationContext,
} from "./alertValidation";

const formData = {
  stream_name: "logs",
  stream_type: "logs",
  query_condition: { sql: "SELECT * FROM logs", vrl_function: "" },
} as unknown as AlertFormData;

const makeContext = (): ValidationContext => ({
  store: { state: { selectedOrganization: { identifier: "default" } } },
  t: ((key: string) => key) as ValidationContext["t"],
  sqlQueryErrorMsg: { value: "" },
  vrlFunctionError: { value: "" },
  buildQueryPayload: () => ({ query: { start_time: 0, sql: "" }, aggs: {} }),
  getParser: () => true,
});

describe("validateSqlQuery verdicts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const runValidation = async (search: () => Promise<unknown>) => {
    vi.useFakeTimers();
    vi.mocked(searchService.search).mockImplementation(search as typeof searchService.search);
    const context = makeContext();
    const done = validateSqlQuery(formData, context);
    await vi.advanceTimersByTimeAsync(300);
    return { context, verdict: await done };
  };

  it("reports a 400 with a message as a SQL error and shows it", async () => {
    const { context, verdict } = await runValidation(() =>
      Promise.reject({ response: { status: 400, data: { message: "bad sql" } } }),
    );

    expect(verdict).toBe("sql_error");
    expect(context.sqlQueryErrorMsg.value).toBe("bad sql");
  });

  it("reports a VRL failure as a function error", async () => {
    const { context, verdict } = await runValidation(() =>
      Promise.resolve({ data: { function_error: "vrl failed" } }),
    );

    expect(verdict).toBe("function_error");
    expect(context.vrlFunctionError.value).toBe("vrl failed");
  });

  it.each([
    ["a 403", { response: { status: 403, data: { message: "Unauthorized Access" } } }],
    ["a 500 without a message", { response: { status: 500, data: {} } }],
    ["a network error", new Error("Network Error")],
  ])("treats %s as a failed check, not a SQL error", async (_, failure) => {
    const { context, verdict } = await runValidation(() => Promise.reject(failure));

    expect(verdict).toBe("request_failed");
    expect(context.sqlQueryErrorMsg.value).toBe("");
  });

  it("lets only the newest check write the inline error", async () => {
    vi.useFakeTimers();
    let failOlder: (reason: unknown) => void = () => {};
    vi.mocked(searchService.search)
      .mockImplementationOnce(() => new Promise((_, reject) => (failOlder = reject)) as never)
      .mockImplementationOnce(() => Promise.resolve({ data: {} }) as never);
    const context = makeContext();
    const older = validateSqlQuery(formData, context);
    await vi.advanceTimersByTimeAsync(100);
    const newer = validateSqlQuery(formData, context);
    await vi.advanceTimersByTimeAsync(300);
    expect(await newer).toBe("valid");

    failOlder({ response: { status: 400, data: { message: "old sql" } } });

    expect(await older).toBe("sql_error");
    expect(context.sqlQueryErrorMsg.value).toBe("");
  });

  it.each([
    ["a passing query", (h: any) => h.complete(), "valid", ""],
    [
      "a 400 mid-stream",
      (h: any) => h.error({}, { content: { code: 400, message: "bad sql" } }),
      "sql_error",
      "bad sql",
    ],
  ])("checks %s while editing over the streaming search", async (_case, answer, verdict, shown) => {
    vi.useFakeTimers();
    streamed.mockImplementation((_req: unknown, handlers: any) => answer(handlers));
    const context = makeContext();
    const done = validateSqlQuery(formData, context, "edit");
    await vi.advanceTimersByTimeAsync(300);

    expect(await done).toBe(verdict);
    expect(context.sqlQueryErrorMsg.value).toBe(shown);
    expect(searchService.search).not.toHaveBeenCalled();
  });

  it("reports a passing query as valid", async () => {
    const { verdict } = await runValidation(() => Promise.resolve({ data: {} }));

    expect(verdict).toBe("valid");
  });
});

describe("validateSqlQuery on save (the save path's check)", () => {
  afterEach(() => vi.clearAllMocks());

  it("checks the SQL it was given at once", async () => {
    vi.mocked(searchService.search).mockReturnValue(
      Promise.reject({ response: { status: 400, data: { message: "bad sql" } } }) as any,
    );
    const context = makeContext();
    const sql = 'SELECT count(*) FROM "logs" WHERE';

    const result = validateSqlQuery(
      { ...formData, query_condition: { sql, vrl_function: "" } } as AlertFormData,
      context,
      "save",
    );

    await expect(result).resolves.toBe("sql_error");
    expect(vi.mocked(searchService.search).mock.calls[0][0].query.query.sql).toBe(sql);
    expect(context.sqlQueryErrorMsg.value).toBe("bad sql");
  });

  it("base64-encodes the SQL when the request is marked base64", async () => {
    vi.mocked(searchService.search).mockResolvedValue({ data: {} } as any);
    const context = {
      ...makeContext(),
      buildQueryPayload: () => ({
        query: { start_time: 0, sql: "" },
        aggs: {},
        encoding: "base64",
      }),
    };

    await expect(validateSqlQuery(formData, context, "save")).resolves.toBe("valid");
    expect(vi.mocked(searchService.search).mock.calls[0][0].query.query.sql).toBe(
      btoa("SELECT * FROM logs"),
    );
  });

  it("sends nothing when the local parser refuses the SQL", async () => {
    const context = { ...makeContext(), getParser: () => false };

    await expect(validateSqlQuery(formData, context, "save")).resolves.toBe("skipped");
    expect(searchService.search).not.toHaveBeenCalled();
  });

  it("resolves at once for empty SQL and clears the error", async () => {
    const context = makeContext();
    context.sqlQueryErrorMsg.value = "old error";

    await expect(
      validateSqlQuery(
        { ...formData, query_condition: { sql: "  ", vrl_function: "" } } as AlertFormData,
        context,
        "save",
      ),
    ).resolves.toBe("skipped");
    expect(context.sqlQueryErrorMsg.value).toBe("");
  });
});

describe("saveAlertJson with a builder (custom condition) alert", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const builderTree = (rootOperator: "AND" | "OR", nestedOperator: "AND" | "OR") => ({
    filterType: "group",
    logicalOperator: rootOperator,
    groupId: "g0",
    conditions: [
      {
        filterType: "condition",
        column: "level",
        operator: "=",
        value: "error",
        ignore_case: false,
        logicalOperator: rootOperator,
        id: "c1",
      },
      {
        filterType: "group",
        logicalOperator: nestedOperator,
        groupId: "g1",
        conditions: [
          {
            filterType: "condition",
            column: "code",
            operator: ">=",
            value: "500",
            logicalOperator: nestedOperator,
            id: "c2",
          },
          {
            filterType: "condition",
            column: "message",
            operator: "contains",
            value: "timeout",
            logicalOperator: nestedOperator,
            id: "c3",
          },
          {
            filterType: "condition",
            column: "trace_id",
            operator: "is_null",
            value: "",
            logicalOperator: nestedOperator,
            id: "c4",
          },
        ],
      },
    ],
  });

  const builderAlert = (conditions: unknown, type = "custom") => ({
    name: "builder_alert",
    stream_type: "logs",
    stream_name: "app",
    is_real_time: false,
    query_condition: {
      type,
      conditions,
      sql: type === "sql" ? "SELECT level FROM app" : "",
      promql: null,
      promql_condition: null,
      aggregation: null,
      vrl_function: null,
      multi_time_range: [],
    },
    trigger_condition: {
      period: 10,
      operator: ">=",
      frequency: 5,
      cron: "",
      threshold: 3,
      silence: 10,
      frequency_type: "minutes",
      timezone: "UTC",
    },
    destinations: ["slack"],
    context_attributes: [],
    enabled: true,
  });

  const run = async (alert: unknown) => {
    vi.mocked(alertsService.create_by_alert_id).mockResolvedValue({ data: {} } as any);
    vi.mocked(searchService.search).mockResolvedValue({ data: {} } as any);
    const t = ((key: string) => key) as JsonValidationContext["t"];
    const store = {
      state: { selectedOrganization: { identifier: "default" }, userInfo: { email: "a@b.c" } },
    };
    const validationErrors = { value: [] as string[] };
    const showJsonEditorDialog = { value: true };
    const context: JsonValidationContext = {
      store,
      t,
      streams: { value: { logs: [{ name: "app" }] } },
      getStreams: vi.fn(),
      getParser: () => true,
      buildQueryPayload: () => ({ query: { start_time: 0, sql: "" }, aggs: {} }),
      prepareAndSaveAlert: async (data: any) => {
        await prepareAndSaveAlert(data, {
          store,
          t,
          props: { isUpdated: false },
          emit: vi.fn(),
          router: { currentRoute: { value: { query: {} } } },
          isAggregationEnabled: { value: false },
          activeFolderId: { value: "default" },
          handleAlertError: vi.fn(),
        });
      },
    };
    await saveAlertJson(
      JSON.stringify(alert),
      { destinations: [{ name: "slack" }] },
      validationErrors,
      showJsonEditorDialog,
      vi.fn(),
      context,
    );
    const call = vi.mocked(alertsService.create_by_alert_id).mock.calls[0];
    return { errors: validationErrors.value, saved: call?.[1] as any };
  };

  it.each([
    ["AND", "OR"],
    ["OR", "AND"],
  ] as const)("saves a %s root with a nested %s group unchanged", async (root, nested) => {
    const tree = builderTree(root, nested);
    const { errors, saved } = await run(builderAlert(cloneDeep(tree)));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual({ version: 2, conditions: tree });
  });

  it("accepts the backend's version 2 envelope as is", async () => {
    const envelope = { version: 2, conditions: builderTree("AND", "OR") };
    const { errors, saved } = await run(builderAlert(cloneDeep(envelope)));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual(envelope);
  });

  it("fills value for a unary leaf that omits it, as the backend requires", async () => {
    const tree: any = builderTree("AND", "OR");
    delete tree.conditions[1].conditions[2].value;
    const { errors, saved } = await run(builderAlert(tree));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions.conditions.conditions[1].conditions[2].value).toBe("");
  });

  it("still saves a legacy or/and alert with its conditions", async () => {
    const legacy = { or: [{ column: "level", operator: "=", value: "error", ignore_case: false }] };
    const { errors, saved } = await run(builderAlert(cloneDeep(legacy)));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual(legacy);
  });

  it("fills value for a unary leaf of a legacy or/and alert", async () => {
    const legacy = { and: [{ column: "trace_id", operator: "is_null" }] };
    const { errors, saved } = await run(builderAlert(legacy));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual({
      and: [{ column: "trace_id", operator: "is_null", value: "" }],
    });
  });

  it("still converts a legacy items alert to the backend shape", async () => {
    const legacy = {
      groupId: "g",
      label: "and",
      items: [{ column: "level", operator: "=", value: "error", ignore_case: true, id: "1" }],
    };
    const { errors, saved } = await run(builderAlert(legacy));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual({
      and: [{ column: "level", operator: "=", value: "error", ignore_case: true }],
    });
  });

  it("sends an SQL alert's conditions as an empty list the server accepts", async () => {
    const { errors, saved } = await run(builderAlert(builderTree("AND", "OR"), "sql"));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual([]);
  });

  it.each([
    [
      "a leaf without logicalOperator",
      (tree: any) => delete tree.conditions[0].logicalOperator,
      "alerts.validation.conditionLogicalOperator",
    ],
    [
      "a lower-case logicalOperator",
      (tree: any) => (tree.conditions[1].conditions[0].logicalOperator = "or"),
      "alerts.validation.conditionLogicalOperator",
    ],
    [
      "an operator the backend does not know",
      (tree: any) => (tree.conditions[1].conditions[1].operator = "like"),
      "alerts.validation.invalidOperatorInCondition",
    ],
    [
      "a leaf without a column",
      (tree: any) => (tree.conditions[0].column = ""),
      "alerts.validation.conditionIncomplete",
    ],
    [
      "a binary leaf without a value",
      (tree: any) => delete tree.conditions[0].value,
      "alerts.validation.conditionIncomplete",
    ],
    [
      "a nested group without logicalOperator",
      (tree: any) => delete tree.conditions[1].logicalOperator,
      "alerts.validation.invalidConditionGroup",
    ],
    [
      "an item with an unknown filterType",
      (tree: any) => (tree.conditions[0].filterType = "rule"),
      "alerts.validation.invalidConditionGroup",
    ],
    [
      "a non-boolean ignore_case",
      (tree: any) => (tree.conditions[0].ignore_case = "yes"),
      "alerts.validation.ignoreCaseBoolean",
    ],
    [
      "a non-boolean case_insensitive",
      (tree: any) => (tree.conditions[1].conditions[0].case_insensitive = "false"),
      "alerts.validation.caseInsensitiveBoolean",
    ],
    [
      "an empty in list",
      (tree: any) => Object.assign(tree.conditions[1].conditions[0], { operator: "in", value: [] }),
      "alerts.validation.invalidConditionValue",
    ],
    [
      "an in list with an object item",
      (tree: any) =>
        Object.assign(tree.conditions[1].conditions[0], { operator: "not_in", value: [{}] }),
      "alerts.validation.invalidConditionValue",
    ],
    [
      "a starts_with without a scalar value",
      (tree: any) =>
        Object.assign(tree.conditions[1].conditions[1], { operator: "starts_with", value: null }),
      "alerts.validation.invalidConditionValue",
    ],
    [
      "a regex that is not a string",
      (tree: any) => Object.assign(tree.conditions[0], { operator: "re_match", value: 5 }),
      "alerts.validation.invalidConditionValue",
    ],
    [
      "a root group with a bad logicalOperator",
      (tree: any) => (tree.logicalOperator = "XOR"),
      "alerts.validation.invalidConditionsFormat",
    ],
  ])("rejects %s before calling the server", async (_name, breakIt, error) => {
    const tree = builderTree("AND", "OR");
    breakIt(tree);
    const { errors, saved } = await run(builderAlert(tree));

    expect(errors).toContain(error);
    expect(saved).toBeUndefined();
  });

  it("saves the extended operators with values the backend accepts", async () => {
    const tree: any = builderTree("AND", "OR");
    Object.assign(tree.conditions[1].conditions[0], { operator: "in", value: ["500", 503] });
    Object.assign(tree.conditions[1].conditions[1], {
      operator: "re_match",
      value: "time(out)?",
      case_insensitive: true,
    });
    tree.conditions[0].operator = "starts_with";
    const { errors, saved } = await run(builderAlert(cloneDeep(tree)));

    expect(errors).toEqual([]);
    expect(saved.query_condition.conditions).toEqual({ version: 2, conditions: tree });
  });

  it("accepts what the form accepts: a new line after SELECT, and no cooldown", async () => {
    const alert = builderAlert([], "sql");
    alert.query_condition.sql = "SELECT\n  level\nFROM app";
    alert.trigger_condition.silence = 0;
    const { saved, errors } = await run(alert);
    expect(errors).toEqual([]);
    expect(saved.trigger_condition.silence).toBe(0);
  });

  it("rejects a bad leaf inside a version 2 envelope", async () => {
    const tree: any = builderTree("AND", "OR");
    tree.conditions[1].conditions[0].logicalOperator = "and";
    const { errors, saved } = await run(builderAlert({ version: 2, conditions: tree }));

    expect(errors).toContain("alerts.validation.conditionLogicalOperator");
    expect(saved).toBeUndefined();
  });

  it("rejects a version 2 envelope without a group", async () => {
    const { errors, saved } = await run(builderAlert({ version: 2 }));

    expect(errors).toContain("alerts.validation.invalidConditionsFormat");
    expect(saved).toBeUndefined();
  });
});
