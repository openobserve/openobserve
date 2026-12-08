// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Saves of alerts main's form could save: the SQL check gates every SQL save, and query errors jump to the watch section.

import { flushPromises, mount } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import AddAlert from "@/components/alerts/AddAlert.vue";
import alertsService from "@/services/alerts";
import searchService from "@/services/search";
import { toast } from "@/lib/feedback/Toast/useToast";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import i18n from "@/locales";

// Shared so the SQL → stream-name sync tests can parse a FROM clause and fail a
// stream lookup; the defaults match the old per-call mocks.
const { getStreamMock, getStreamsMock, sqlParseMock, sqlAstifyMock } = vi.hoisted(() => ({
  getStreamMock: vi.fn(),
  getStreamsMock: vi.fn(),
  sqlParseMock: vi.fn(),
  sqlAstifyMock: vi.fn(() => ({ columns: [] as { expr: { column: string } }[] })),
}));
const STREAM_SCHEMA = {
  schema: [
    { name: "field1", type: "string" },
    { name: "field2", type: "int" },
  ],
};
getStreamMock.mockResolvedValue(STREAM_SCHEMA);
getStreamsMock.mockResolvedValue({ list: [] });

// Desktop by default; a test sets it false to read the form as it renders below lg.
const breakpoint = vi.hoisted(() => ({ lgUp: null as { value: boolean } | null }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  const { ref } = await import("vue");
  breakpoint.lgUp = ref(true);
  return { ...actual, default: () => ({ ...actual.default(), lgUp: breakpoint.lgUp }) };
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: getStreamMock,
    getStreams: getStreamsMock,
  }),
}));

vi.mock("@/composables/useFunctions", () => ({
  default: () => ({ getAllFunctions: vi.fn().mockResolvedValue({ functions: [] }) }),
}));

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  // Save validates scheduled SQL against the backend; a valid query answers with no error.
  return overlayServiceMock(await importOriginal(), {
    default: { search: vi.fn(() => Promise.resolve({ data: {} })) },
  });
});

vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: async () => ({
      astify: sqlAstifyMock,
      parse: sqlParseMock,
      sqlify: vi.fn(),
    }),
  }),
}));

// NOTE: `cron-parser` is deliberately NOT mocked. It is a pure, fast library and
// the cron save gate below asserts real interval math. (There used to be a
// `{ default: { parseExpression: vi.fn() } }` mock here — stale: queryUtils calls
// `CronExpressionParser.parse`, so the mock made EVERY expression, valid or not,
// throw "Invalid cron expression". queryUtils.spec.ts uses the real parser too.)

vi.mock("@/utils/zincutils", async () => {
  const actual: any = await vi.importActual("@/utils/zincutils");
  return {
    ...actual,
    getUUID: vi.fn(() => "mock-uuid"),
    getTimezonesByOffset: vi.fn(() => Promise.resolve(["UTC"])),
  } as any;
});

// Toast returns a dismiss fn (loading toast). No-op in tests.
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create_by_alert_id: vi.fn(() =>
        Promise.resolve({ data: { code: 200, message: "Alert saved" } }),
      ),
      update_by_alert_id: vi.fn(() => Promise.resolve({ data: { success: true } })),
      generate_sql: vi.fn(() => Promise.resolve({ data: { sql: "SELECT * FROM test" } })),
      validateComposite: vi.fn(() =>
        Promise.resolve({
          data: {
            valid: true,
            canonical_expression: "({id-a} && {id-b})",
            children: [],
            warnings: [],
            errors: [],
            result: true,
            result_level: "critical",
          },
        }),
      ),
      listByFolderId: vi.fn(() => Promise.resolve({ data: { list: [] } })),
      toggle_state_by_alert_id: vi.fn((_org: string, _id: string, enable: boolean) =>
        Promise.resolve({ data: { enabled: enable } }),
      ),
    },
  });
});

vi.mock("@/services/anomaly_detection", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get: vi.fn(),
      create: vi.fn(() => Promise.resolve({ data: { id: "anom-1" } })),
      update: vi.fn(() => Promise.resolve({ data: { id: "anom-1" } })),
      triggerTraining: vi.fn(() => Promise.resolve({})),
    },
  });
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

const stubs = {
  QueryConfig: true,
  AlertSettings: true,
  CompareWithPast: true,
  Advanced: true,
  PreviewAlert: true,
  AlertSummary: true,
  // Custom stub exposing validate() so the template ref (anomalyStep2Ref) the
  // orchestrator calls during saveAnomalyDetection resolves truthy.
  AnomalyDetectionConfig: {
    name: "AnomalyDetectionConfigStub",
    props: ["previewSql"],
    template: "<div />",
    methods: {
      async validate() {
        return true;
      },
    },
  },
  AnomalyAlerting: true,
  AnomalySummary: true,
  AnomalyDataPreview: true,
  JsonEditor: true,
  InlineSelectFolderDropdown: true,
  OPageHeader: true,
};

const mountAlert = (props: Record<string, any> = {}, options: Record<string, any> = {}) =>
  mount(AddAlert, {
    global: { provide: { store }, plugins: [i18n, router], stubs },
    props,
    ...options,
  });

/** Seed a complete, valid scheduled-custom alert into the ONE form. */
const seedValidScheduled = (form: any) => {
  form.setFieldValue("name", "test_alert");
  form.setFieldValue("stream_type", "logs");
  form.setFieldValue("stream_name", "_rundata");
  form.setFieldValue("destinations", ["dest1"]);
  form.setFieldValue("query_condition.type", "custom");
  form.setFieldValue("trigger_condition", {
    period: 10,
    operator: ">=",
    frequency: 10,
    cron: "",
    threshold: 3,
    silence: 10,
    frequency_type: "minutes",
    timezone: "UTC",
  });
};

/** jsdom has no scrolling; the section jump calls one of these. */
const stubScrolling = () => {
  const saved = [
    [HTMLElement.prototype, "scrollTo"],
    [Element.prototype, "scrollIntoView"],
  ] as const;
  const originals = saved.map(([proto, key]) => Object.getOwnPropertyDescriptor(proto, key));
  for (const [proto, key] of saved) {
    Object.defineProperty(proto, key, { configurable: true, writable: true, value: vi.fn() });
  }
  return () =>
    saved.forEach(([proto, key], i) => {
      const original = originals[i];
      if (original) Object.defineProperty(proto, key, original);
      else delete (proto as unknown as Record<string, unknown>)[key];
    });
};

/** A saved scheduled alert as the edit page loads it. */
const savedAlert = (over: Record<string, any> = {}) => ({
  id: "alert-1",
  name: "errors_alert",
  stream_type: "logs",
  stream_name: "app_logs",
  is_real_time: false,
  pending_period_sec: 0,
  query_condition: {
    type: "custom",
    conditions: null,
    sql: "",
    promql: "",
    promql_condition: null,
    aggregation: null,
    vrl_function: "",
    multi_time_range: [],
  },
  trigger_condition: {
    period: 10,
    operator: ">=",
    frequency: 10,
    threshold: 3,
    silence: 10,
    frequency_type: "minutes",
    timezone: "UTC",
  },
  destinations: ["email"],
  context_attributes: {},
  description: "",
  row_template: "",
  row_template_type: "String",
  enabled: true,
  ...over,
});

describe("AddAlert — saves main's form allowed", () => {
  let wrapper: any;
  let unstubScrolling: () => void;

  beforeEach(() => {
    unstubScrolling = stubScrolling();
    vi.mocked(searchService.search).mockResolvedValue({ data: {} } as never);
    sqlAstifyMock.mockReturnValue({ columns: [] });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.clearAllMocks();
    unstubScrolling();
  });

  const sqlAlert = (sql: string) =>
    savedAlert({ query_condition: { ...savedAlert().query_condition, type: "sql", sql } });

  const save = async () => {
    await wrapper.vm.form.handleSubmit();
    await flushPromises();
  };

  it.each([
    ["a 500", { response: { status: 500, data: { message: "upstream down" } } }],
    ["a network error", new Error("Network Error")],
  ])("blocks the save, as main did, when the SQL check hits %s", async (_, failure) => {
    vi.mocked(searchService.search).mockRejectedValueOnce(failure);
    wrapper = mountAlert();
    await flushPromises();
    seedValidScheduled(wrapper.vm.form);
    wrapper.vm.form.setFieldValue("query_condition.type", "sql");
    wrapper.vm.form.setFieldValue(
      "query_condition.sql",
      'SELECT count(*) AS total FROM "_rundata"',
    );
    const scrollToSection = vi.fn();
    wrapper.vm.$refs.snapScrollRef.scrollToSection = scrollToSection;

    await save();

    expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    expect(scrollToSection).toHaveBeenCalledWith("watch");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: i18n.global.t("alerts.messages.sqlValidationRequestFailed"),
      }),
    );
  });

  it("shows the failed SQL check inline under the query, as main did", async () => {
    vi.mocked(searchService.search).mockRejectedValueOnce({
      response: { status: 500, data: { message: "upstream down" } },
    });
    wrapper = mountAlert();
    await flushPromises();
    seedValidScheduled(wrapper.vm.form);
    wrapper.vm.form.setFieldValue("query_condition.type", "sql");
    wrapper.vm.form.setFieldValue(
      "query_condition.sql",
      'SELECT count(*) AS total FROM "_rundata"',
    );

    await save();

    expect(wrapper.vm.sqlQueryErrorMsg).toBe(
      i18n.global.t("alerts.messages.sqlValidationRequestFailed"),
    );
  });

  it("checks the stored SQL on an edit that keeps it, as main did, then saves", async () => {
    wrapper = mountAlert({
      isUpdated: true,
      modelValue: sqlAlert('SELECT count(*) AS total FROM "app_logs"'),
      destinations: [{ name: "email" }],
    });
    await flushPromises();

    await save();

    expect(searchService.search).toHaveBeenCalledWith(expect.objectContaining({ validate: true }));
    expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
  });

  it("jumps to the watch section, where the SQL editor is, when the SQL check reports an error", async () => {
    vi.mocked(searchService.search).mockRejectedValueOnce({
      response: { status: 400, data: { message: "Invalid syntax" } },
    });
    wrapper = mountAlert();
    await flushPromises();
    seedValidScheduled(wrapper.vm.form);
    wrapper.vm.form.setFieldValue("query_condition.type", "sql");
    wrapper.vm.form.setFieldValue("query_condition.sql", "SELECT * FROM logs");
    const scrollToSection = vi.fn();
    wrapper.vm.$refs.snapScrollRef.scrollToSection = scrollToSection;

    await save();

    expect(scrollToSection).toHaveBeenCalledWith("watch");
    expect(scrollToSection).not.toHaveBeenCalledWith("condition");
    expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
  });

  it("jumps to the watch section, where the filters are, when a filter uses a field the stream lacks", async () => {
    wrapper = mountAlert();
    await flushPromises();
    seedValidScheduled(wrapper.vm.form);
    wrapper.vm.originalStreamFields = [{ label: "field1", value: "field1" }];
    wrapper.vm.form.setFieldValue("query_condition.conditions", {
      filterType: "group",
      logicalOperator: "AND",
      conditions: [{ filterType: "condition", column: "ghost", operator: "=", value: "x" }],
    });
    const scrollToSection = vi.fn();
    wrapper.vm.$refs.snapScrollRef.scrollToSection = scrollToSection;

    await save();

    expect(scrollToSection).toHaveBeenCalledWith("watch");
    expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
  });
});
