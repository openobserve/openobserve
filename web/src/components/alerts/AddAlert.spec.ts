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

// ── AddAlert orchestrator (OForm + Zod owner pattern) ────────────────────────
// Behaviour-first spec. The wizard OWNS the ONE <OForm>; these tests drive the
// real form (form.handleSubmit) and assert schema-gated block-on-invalid + the
// EXACT save payload (Rule ④). Heavy step children are stubbed (the form is the
// single source of truth, so the save chain doesn't depend on their markup); the
// composed schema still validates from the seeded form values + default `_meta`.

import { flushPromises, mount } from "@vue/test-utils";
import { computed, defineComponent, h, ref } from "vue";
import { describe, it, expect, vi, afterEach, beforeEach, onTestFinished } from "vitest";
import AddAlert from "@/components/alerts/AddAlert.vue";
import AlertFormSection from "@/components/alerts/AlertFormSection.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import alertsService from "@/services/alerts";
import searchService from "@/services/search";
import { toast } from "@/lib/feedback/Toast/useToast";
import anomalyDetectionService from "@/services/anomaly_detection";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import { ALERT_FORM_CONTEXT_KEY } from "@/components/alerts/alertFormContext";
import { b64EncodeUnicode } from "@/utils/zincutils";
import router from "@/test/unit/helpers/router";
import i18n from "@/locales";
import { generateWhereClause } from "@/utils/alerts/alertQueryBuilder";
import AlertIntentStart from "./AlertIntentStart.vue";
import { buildEventFill, buildMetricFill } from "@/utils/alerts/alertIntents";
import { useIntentState } from "@/composables/alerts/useIntentState";
import autoresolveService from "@/services/autoresolve";
import { queryClient } from "@/composables/query/queryClient";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveRefusal, autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";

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

const readinessOverride = vi.hoisted(() => ({ ready: null as { value: unknown[] } | null }));
vi.mock("@/components/alerts/starter/libraryPaneData", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/alerts/starter/libraryPaneData")>();
  return {
    ...actual,
    useLibraryReadiness: (...args: Parameters<typeof actual.useLibraryReadiness>) => {
      const real = actual.useLibraryReadiness(...args);
      return readinessOverride.ready ? { ...real, ready: readinessOverride.ready } : real;
    },
  };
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
  // Custom stub exposing validate() so the template ref (anomalyStep2Ref) the
  // orchestrator calls during saveAnomalyDetection resolves truthy.
  AnomalyDetectionConfig: {
    name: "AnomalyDetectionConfigStub",
    template: "<div />",
    methods: {
      async validate() {
        return true;
      },
    },
  },
  AnomalyAlerting: true,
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

const focusedTestId = () => document.activeElement?.getAttribute("data-test");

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

describe("AddAlert (OForm owner)", () => {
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

  describe("schema-gated save (block-on-invalid)", () => {
    it("blocks save when required fields are empty and does NOT call the create service", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("blocks save when the name is missing and there is nothing to auto-name it after", async () => {
      // With no stream chosen the generator has nothing to say, so the name
      // stays genuinely empty and the schema rule is what stops the save.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("stream_name", "");
      form.setFieldValue("name", "");

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("auto-names a nameless alert on Save rather than blocking, once a stream is chosen", async () => {
      // The schema rule above is the backstop for the case where the generator has nothing to offer.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("name", "");
      await wrapper.vm.saveAlert();
      await flushPromises();
      expect(JSON.stringify(vi.mocked(alertsService.create_by_alert_id).mock.calls)).toContain(
        '"name":"log_count"',
      );
    });

    it("blocks save when the name contains unsupported characters (§4 restore)", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("name", "bad name"); // space is unsupported

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("saves an alert with no destination", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("destinations", []);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect((alertsService.create_by_alert_id as any).mock.calls[0][1].destinations).toEqual([]);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: i18n.global.t("alerts.messages.alertSavedNoDestination"),
        }),
      );
    });
    // The host leaves after a save; a reset first would flash a blank alert of another type.
    it("keeps the saved real-time alert on screen until the host leaves", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("is_real_time", "true");

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted("update:list")).toBeTruthy();
      expect(form.state.values).toMatchObject({ name: "test_alert", is_real_time: "true" });
    });
  });

  describe("runbook URL", () => {
    it("saves the trimmed link with the alert", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("runbook_url", "  https://wiki.example.com/runbooks/checkout ");

      await form.handleSubmit();
      await flushPromises();

      expect(vi.mocked(alertsService.create_by_alert_id).mock.calls[0][1]).toMatchObject({
        runbook_url: "https://wiki.example.com/runbooks/checkout",
      });
    });

    it("blocks the save on a link the server would refuse", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("runbook_url", "wiki/runbooks/checkout");

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });
  });

  // The pre-save gates that are NOT schema rules — re-homed from the old
  // QueryConfig.validate() into useAlertForm.runImperativeQueryChecks (run at
  // the top of onSubmit, i.e. only after the composed schema passes). Same
  // toast messages as pre-migration.
  describe("imperative query-text gates (runImperativeQueryChecks)", () => {
    it("opens the SQL tab with the builder's alert SQL, and keeps a query of the user's own", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      await flushPromises();
      form.setFieldValue("query_condition.type", "sql");
      await vi.waitFor(() =>
        expect(form.state.values.query_condition.sql).toBe("SELECT _timestamp FROM test"),
      );

      form.setFieldValue("query_condition.sql", "SELECT a FROM b");
      form.setFieldValue("query_condition.type", "custom");
      await flushPromises();
      form.setFieldValue("query_condition.type", "sql");
      await flushPromises();
      expect(form.state.values.query_condition.sql).toBe("SELECT a FROM b");
    });

    it("blocks a SQL save when the SQL query is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      vi.mocked(alertsService.generate_sql).mockRejectedValueOnce(new Error("no builder SQL"));
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("_meta.tab", "sql");
      form.setFieldValue("query_condition.sql", "");

      await form.handleSubmit();
      await flushPromises();

      // With no other mode holding a query, an empty editor is a field error, not a toast.
      expect(form.state.isValid).toBe(false);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="add-alert-section-watch-errors"]').exists()).toBe(true);
    });

    // Save is clicked straight from the editor: the blur check has not run yet,
    // so save itself must validate the SQL it is about to send.
    it("blocks a SQL save and jumps to the watch section when the SQL check reports an error", async () => {
      vi.mocked(searchService.search).mockRejectedValueOnce({
        response: { status: 400, data: { message: "Invalid syntax" } },
      });
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", "SELECT * FROM logs");
      const scrollToSection = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;

      await form.handleSubmit();
      await flushPromises();

      expect(scrollToSection).toHaveBeenCalledWith("watch");
      expect(vi.mocked(searchService.search).mock.calls[0][0]).toMatchObject({
        validate: true,
        query: { query: { sql: "SELECT * FROM logs" } },
      });
      expect(wrapper.vm.sqlQueryErrorMsg).toBe("Invalid syntax");

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Please fix the SQL error before saving.",
        }),
      );
      expect(wrapper.find('[data-test="add-alert-section-watch-errors"]').exists()).toBe(true);
    });

    // The blur-triggered check has not run yet when Save is clicked straight from the editor.
    describe("SQL validated at Save", () => {
      type SeedableForm = { setFieldValue: (path: string, value: unknown) => void };
      const seedSql = (form: SeedableForm, sql: string) => {
        seedValidScheduled(form);
        form.setFieldValue("is_real_time", "false");
        form.setFieldValue("query_condition.type", "sql");
        form.setFieldValue("query_condition.sql", sql);
      };

      const saveSettled = async () => {
        await wrapper.vm.form.handleSubmit();
        await flushPromises();
      };

      it("blocks an immediate save of invalid SQL and makes no save request", async () => {
        vi.mocked(searchService.search).mockRejectedValueOnce({
          response: { status: 400, data: { message: "SQL error: syntax error at FROM" } },
        });
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, "SELECT FROM WHERE oops");
        const scrollToSection = vi.fn();
        wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;

        await wrapper.vm.form.handleSubmit();
        await vi.waitFor(() => expect(scrollToSection).toHaveBeenCalledWith("watch"), {
          timeout: 2000,
        });
        await flushPromises();

        expect(searchService.search).toHaveBeenCalledWith(
          expect.objectContaining({ validate: true }),
        );
        expect(wrapper.vm.sqlQueryErrorMsg).toBe("SQL error: syntax error at FROM");
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ message: "Please fix the SQL error before saving." }),
        );
        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      });

      it("saves valid SQL after checking that same SQL", async () => {
        const sql = 'SELECT count(*) AS total FROM "_rundata"';
        vi.mocked(searchService.search).mockResolvedValueOnce({ data: {} } as never);
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, sql);

        await wrapper.vm.form.handleSubmit();
        await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1), {
          timeout: 2000,
        });

        const [check] = vi.mocked(searchService.search).mock.calls[0];
        expect(check).toEqual(expect.objectContaining({ validate: true }));
        // The validator sends the SQL as typed; any base64 encoding happens later in the service.
        expect(check.query.query.sql).toBe(sql);
        const [, payload] = vi.mocked(alertsService.create_by_alert_id).mock.calls[0];
        expect(payload.query_condition.sql).toBe(check.query.query.sql);
        expect(wrapper.vm.sqlQueryErrorMsg).toBe("");
      });

      it("names the failure in the toast when the save gets no response", async () => {
        vi.mocked(searchService.search).mockResolvedValueOnce({ data: {} } as never);
        vi.mocked(alertsService.create_by_alert_id).mockRejectedValueOnce(
          new Error("Network Error"),
        );
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');

        await saveSettled();
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              variant: "error",
              message: "Couldn't save the alert. Check your connection and try again.",
            }),
          ),
        );
      });

      it("names the HTTP status when the save fails with an empty body", async () => {
        vi.mocked(searchService.search).mockResolvedValueOnce({ data: {} } as never);
        vi.mocked(alertsService.create_by_alert_id).mockRejectedValueOnce({
          response: { status: 502, data: {} },
        });
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');

        await saveSettled();
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              variant: "error",
              message: "Couldn't save the alert (HTTP 502). Try again.",
            }),
          ),
        );
      });

      it("runs the cheap save gates before the SQL check", async () => {
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');
        wrapper.vm.form.setFieldValue("trigger_condition.frequency_type", "cron");
        wrapper.vm.form.setFieldValue("trigger_condition.cron", "not-a-cron");

        await saveSettled();

        expect(searchService.search).not.toHaveBeenCalled();
        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      });

      it("saves once the fresh check clears an error left from an earlier query", async () => {
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');
        wrapper.vm.sqlQueryErrorMsg = "Search stream not found: where";

        await wrapper.vm.form.handleSubmit();
        await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1), {
          timeout: 2000,
        });
      });

      it("blocks the save without a SQL error when the VRL function fails", async () => {
        vi.mocked(searchService.search).mockResolvedValueOnce({
          data: { function_error: "vrl failed" },
        } as never);
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');
        const scrollToSection = vi.fn();
        wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;

        await saveSettled();

        expect(scrollToSection).toHaveBeenCalledWith("watch");
        expect(wrapper.vm.vrlFunctionError).toBe("vrl failed");
        expect(wrapper.vm.sqlQueryErrorMsg).toBe("");
        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      });

      it.each([
        ["a 500", { response: { status: 500, data: { message: "upstream down" } } }],
        ["a network error", new Error("Network Error")],
      ])(
        "blocks the save and says inline that the check could not run, on %s",
        async (_, failure) => {
          vi.mocked(searchService.search).mockRejectedValueOnce(failure);
          wrapper = mountAlert();
          await flushPromises();
          seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');

          await wrapper.vm.form.handleSubmit();
          await flushPromises();

          expect(wrapper.vm.sqlQueryErrorMsg).toBe(
            i18n.global.t("alerts.messages.sqlValidationRequestFailed"),
          );
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              variant: "error",
              message: i18n.global.t("alerts.messages.sqlValidationRequestFailed"),
            }),
          );
          expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
        },
      );

      it("sends no save request when the SQL check cannot run", async () => {
        vi.mocked(searchService.search).mockRejectedValueOnce(new Error("Network Error"));
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT count(*) AS total FROM "_rundata"');

        await wrapper.vm.form.handleSubmit();
        await flushPromises();

        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
        expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
      });

      it("shows the select-all message for a SELECT * query", async () => {
        sqlAstifyMock.mockReturnValue({ columns: [{ expr: { column: "*" } }] });
        wrapper = mountAlert();
        await flushPromises();
        seedSql(wrapper.vm.form, 'SELECT * FROM "_rundata"');

        await saveSettled();

        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: i18n.global.t("alerts.messages.selectAllColumnsNotAllowed"),
          }),
        );
        expect(searchService.search).not.toHaveBeenCalled();
        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      });

      it("checks the stored SQL again when an edit keeps it", async () => {
        const sql = 'SELECT count(*) AS total FROM "app_logs"';
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: savedAlert({
            query_condition: { ...savedAlert().query_condition, type: "sql", sql },
          }),
          destinations: [{ name: "email" }],
        });
        await flushPromises();
        wrapper.vm.form.setFieldValue("query_condition.sql", `  ${sql}\n`);

        await saveSettled();

        expect(searchService.search).toHaveBeenCalledWith(
          expect.objectContaining({ validate: true }),
        );
        expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
      });

      it("checks the stored SQL again when an edit changes its VRL function", async () => {
        const sql = 'SELECT count(*) AS total FROM "app_logs"';
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: savedAlert({
            query_condition: { ...savedAlert().query_condition, type: "sql", sql },
          }),
          destinations: [{ name: "email" }],
        });
        await flushPromises();
        wrapper.vm.form.setFieldValue("query_condition.vrl_function", ".a = 1");

        await saveSettled();

        expect(searchService.search).toHaveBeenCalledWith(
          expect.objectContaining({ validate: true }),
        );
        expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
      });

      it("checks the SQL when an edit changes it", async () => {
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: savedAlert({
            query_condition: {
              ...savedAlert().query_condition,
              type: "sql",
              sql: 'SELECT count(*) AS total FROM "app_logs"',
            },
          }),
          destinations: [{ name: "email" }],
        });
        await flushPromises();
        wrapper.vm.form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "app_logs"');

        await saveSettled();

        expect(searchService.search).toHaveBeenCalledWith(
          expect.objectContaining({ validate: true }),
        );
        expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
      });

      it("does not run the SQL check for a PromQL save", async () => {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        seedValidScheduled(form);
        form.setFieldValue("query_condition.type", "promql");
        form.setFieldValue("query_condition.promql", "up");
        form.setFieldValue("query_condition.promql_condition", {
          column: "value",
          operator: ">=",
          value: 1,
        });

        await form.handleSubmit();
        await flushPromises();

        expect(searchService.search).not.toHaveBeenCalled();
        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      });
    });

    it("saves once the current SQL validates, even if an older check left an error", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs"');
      wrapper.vm.sqlQueryErrorMsg = "Invalid syntax";

      await form.handleSubmit();
      await flushPromises();

      expect(wrapper.vm.sqlQueryErrorMsg).toBe("");
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    // An org that encodes SQL marks the request base64; plain SQL there is a 400 on every Save.
    it("sends the save-time SQL check base64-encoded when the org encodes SQL", async () => {
      const previous = store.state.zoConfig.sql_base64_enabled;
      store.state.zoConfig.sql_base64_enabled = true;
      onTestFinished(() => {
        store.state.zoConfig.sql_base64_enabled = previous;
      });
      const sql = "SELECT count(*) AS n FROM \"logs\" WHERE msg = 'é'";
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", sql);

      await form.handleSubmit();
      await flushPromises();

      const request = vi.mocked(searchService.search).mock.calls.at(-1)![0] as any;
      expect(request.query.encoding).toBe("base64");
      expect(request.query.query.sql).toBe(b64EncodeUnicode(sql));
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("sends SQL it cannot encode unflagged, not plain text under a base64 flag", async () => {
      const previous = store.state.zoConfig.sql_base64_enabled;
      store.state.zoConfig.sql_base64_enabled = true;
      onTestFinished(() => {
        store.state.zoConfig.sql_base64_enabled = previous;
      });
      // A lone surrogate cannot be URI-encoded, so b64EncodeUnicode returns null.
      const sql = "SELECT count(*) AS n FROM \"logs\" WHERE msg = '\uD800'";
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", sql);

      await form.handleSubmit();
      await flushPromises();

      const request = vi.mocked(searchService.search).mock.calls.at(-1)![0] as any;
      expect(request.query).not.toHaveProperty("encoding");
      expect(request.query.query.sql).toBe(sql);
    });

    // The editor stays live while Save waits on the backend check.
    it("re-checks SQL edited while its save-time check is pending, and saves only checked text", async () => {
      let answerFirst: (value: unknown) => void = () => {};
      // An implementation, not queued once-values: an unused one would leak into later tests.
      vi.mocked(searchService.search).mockImplementation((({ query }: any) =>
        query.query.sql.endsWith("WHERE")
          ? Promise.reject({ response: { status: 400, data: { message: "Invalid syntax" } } })
          : new Promise((resolve) => (answerFirst = resolve))) as any);
      onTestFinished(() => {
        vi.mocked(searchService.search).mockImplementation((() =>
          Promise.resolve({ data: {} })) as any);
      });
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs"');

      const saving = form.handleSubmit();
      await vi.waitFor(() => expect(searchService.search).toHaveBeenCalledTimes(1));
      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "logs" WHERE');
      answerFirst({ data: {} });
      await saving;
      await flushPromises();

      expect(vi.mocked(searchService.search).mock.calls[1][0]).toMatchObject({
        query: { query: { sql: 'SELECT count(*) FROM "logs" WHERE' } },
      });
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("blocks a PromQL save when the PromQL query is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "");
      const scrollToSection = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;

      await form.handleSubmit();
      await flushPromises();

      expect(scrollToSection).toHaveBeenCalledWith("watch");

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: "PromQL query cannot be empty." }),
      );
    });

    it("keeps the newer stream type's list when an older type's list arrives last", async () => {
      const replies: Record<string, (value: unknown) => void> = {};
      getStreamsMock.mockImplementation(
        (type: string) => new Promise((resolve) => (replies[type] = resolve)),
      );
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_type", "logs");
      wrapper.vm.updateStreams();
      wrapper.vm.form.setFieldValue("stream_type", "metrics");
      wrapper.vm.updateStreams();

      replies.metrics({ list: [{ name: "cpu_usage" }] });
      await flushPromises();
      replies.logs({ list: [{ name: "app_logs" }] });
      await flushPromises();

      expect(wrapper.vm.streamPickerOptions.map((o: any) => o.value)).toEqual(["cpu_usage"]);
      getStreamsMock.mockResolvedValue({ list: [] });
    });

    // The measure-column rule is SCHEMA-owned (QueryConfig.schema.ts), not an
    // imperative toast — that is what lets the name-bound <OFormSelect> paint
    // itself red (it derives `:error` from the field's own errors). So these
    // assert the FIELD ERROR, not a toast, and must seed `_meta` (QueryConfig is
    // stubbed here, so nothing bridges the discriminators in).
    const seedMeasureAggregation = (form: any, column: string) => {
      form.setFieldValue("query_condition.type", "custom");
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column, operator: ">=", value: 10 },
      });
      form.setFieldValue("_meta.selectedFunction", "avg");
      form.setFieldValue("_meta.aggregationEnabled", true);
    };

    it("blocks a custom measure save when the aggregation column is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.isValid).toBe(false);
      // The error lands on the exact path both the logs and the metrics
      // <OFormSelect> bind, so the field renders it (red border + message).
      const errors = form.getFieldMeta("query_condition.aggregation.having.column")?.errors ?? [];
      expect(errors.map((e: any) => e?.message ?? e)).toContain(
        "Column is required when using an aggregate function.",
      );
    });

    it("blocks a custom measure save when the aggregation column is only whitespace", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "   ");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.isValid).toBe(false);
    });

    it("does NOT block a custom measure save when the aggregation column is set", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      seedMeasureAggregation(form, "field2");
      wrapper.vm.isAggregationEnabled = true;

      await form.handleSubmit();
      await flushPromises();

      const errors = form.getFieldMeta("query_condition.aggregation.having.column")?.errors ?? [];
      expect(errors).toHaveLength(0);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });
  });

  // ── Cron save gates (R4 RESTORE) ──────────────────────────────────────────
  // Pre-migration AlertSettings.validate() ran validateFrequency() first and
  // returned {valid:false, message:cronJobError}; the orchestrator blocked the
  // save, toasted `if (message)`, and switched to the condition tab. After the
  // migration QueryConfig still RENDERED cronError but nothing gated save — a
  // 1-second cron saved happily. Re-homed into runImperativeQueryChecks.
  describe("cron save gates (runImperativeQueryChecks)", () => {
    const seedCron = (form: any, cron: string, timezone = "UTC") => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "custom");
      form.setFieldValue("trigger_condition", {
        period: 10,
        operator: ">=",
        frequency: 10,
        cron,
        threshold: 3,
        silence: 10,
        frequency_type: "cron",
        timezone,
      });
    };

    /** Set the org floor (SECONDS) on the shared test store, restoring after. */
    const withMinInterval = (secs: number | undefined) => {
      const prev = store.state.zoConfig;
      store.state.zoConfig = { ...prev, min_auto_refresh_interval: secs };
      return () => {
        store.state.zoConfig = prev;
      };
    };

    it.each([
      ["below the org minimum", "0 * * * * *", "UTC"],
      ["unparseable", "not-a-cron", "UTC"],
      ["5 fields, not the 6 the server needs", "0 9 * * 1-5", "UTC"],
      ["missing its timezone", "0 */10 * * * *", ""],
    ])("blocks a cron save %s as an issue in When to alert", async (_, cron, timezone) => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        seedCron(wrapper.vm.form, cron, timezone);

        await wrapper.vm.handleSave();
        await flushPromises();

        expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
        expect(toast).not.toHaveBeenCalled();
        expect(wrapper.find('[data-test="add-alert-section-condition-errors"]').exists()).toBe(
          true,
        );
        expect(wrapper.get('[data-test="add-alert-save-reason"]').text()).toContain(
          i18n.global.t("alerts.sections.condition.title"),
        );
      } finally {
        restore();
      }
    });

    it("blocks a cron save when the expression is missing", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedCron(form, "");

      await form.handleSubmit();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it.each([
      ["@daily", true],
      ["@hourly", true],
      ["@minutely", false],
      ["0 0 * * *", false],
    ])("a cron written %s saves as the server reads it: %s", async (cron, saves) => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        seedCron(wrapper.vm.form, cron);
        await wrapper.vm.form.handleSubmit();
        await flushPromises();
        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(saves ? 1 : 0);
      } finally {
        restore();
      }
    });

    it("ALLOWS a cron save when the interval clears the org minimum", async () => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        // Every 10 minutes = 600s > 300s.
        seedCron(form, "0 */10 * * * *");

        await form.handleSubmit();
        await flushPromises();

        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });

    it("does NOT run the cron gate in minutes mode", async () => {
      const restore = withMinInterval(300);
      try {
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        seedValidScheduled(form);
        // A garbage cron is irrelevant while frequency_type is 'minutes'.
        form.setFieldValue("trigger_condition.cron", "not-a-cron");
        // 10 min clears the 5-min floor, so the schema rule passes too.
        form.setFieldValue("_ui.checkEvery", 10);

        await form.handleSubmit();
        await flushPromises();

        expect(toast).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: "Invalid cron expression" }),
        );
        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });
  });

  describe("create save path (payload parity — Rule ④)", () => {
    it("creates an alert with the EXACT payload (keys + types + conditions {version:2})", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);

      const [orgId, payload, folderId] = (alertsService.create_by_alert_id as any).mock.calls[0];

      expect(orgId).toBe("default");
      expect(folderId).toBeDefined();

      // ── EXACT top-level key set (Rule ④ payload parity) ──────────────────
      // Asserted as a SET, not key-by-key: a subset check cannot catch a NEW
      // form-only key leaking to the backend. The form value set is cloneDeep'd
      // wholesale into the payload, so every key seeded into the form ships
      // unless getAlertPayload drops it (it strips uuid/_ui/_meta/logGroupBy —
      // alertPayload.ts:70-84). This list = defaultAlertValue()'s 20 keys
      // (useAlertForm.ts:107-161); prepareAndSaveAlert only re-stamps keys that
      // already exist (folder_id/createdAt/owner/lastTriggeredAt/lastEditedBy).
      // If this fails, do NOT just add the key — check whether it BELONGS on the
      // wire or needs stripping in getAlertPayload.
      //
      // `notify_on_recovery` / `keep_firing_for` / `recovery_destinations` were
      // checked against the same rule and BELONG: all three are columns on the
      // alerts table (entity/alerts.rs `notify_on_recovery` /
      // `keep_firing_for_seconds` / `recovery_destinations`), all three are on
      // the HTTP model, and all three round-trip — save then GET returns them.
      // They are not form-only state. `warning_destinations` is the same: a
      // column on the alerts table, on the HTTP model, and it round-trips.
      expect(Object.keys(payload).sort()).toEqual(
        [
          "context_attributes",
          "createdAt",
          "creates_incident",
          "description",
          "destinations",
          "enabled",
          "folder_id",
          "is_real_time",
          "lastEditedBy",
          "lastTriggeredAt",
          "name",
          "owner",
          "query_condition",
          "row_template",
          "row_template_type",
          "stream_name",
          "stream_type",
          "template",
          "trigger_condition",
          "updatedAt",
          "pending_period_sec",
          "notify_on_recovery",
          "recovery_destinations",
          "warning_destinations",
          "keep_firing_for",
          "suppress_repeats",
        ].sort(),
      );

      // is_real_time coerced string → boolean
      expect(payload.is_real_time).toBe(false);
      // numeric trigger fields parseInt'd to numbers
      expect(payload.trigger_condition.threshold).toBe(3);
      expect(typeof payload.trigger_condition.threshold).toBe("number");
      expect(payload.trigger_condition.period).toBe(10);
      expect(payload.trigger_condition.frequency).toBe(10);
      expect(payload.trigger_condition.silence).toBe(10);
      // context_attributes array → object (empty here)
      expect(payload.context_attributes).toEqual({});
      // custom + aggregation disabled → aggregation null
      expect(payload.query_condition.aggregation).toBeNull();
      // sql/custom → promql_condition null
      expect(payload.query_condition.promql_condition).toBeNull();
      // conditions wrapped { version: 2, conditions }
      expect(payload.query_condition.conditions).toHaveProperty("version", 2);
      expect(payload.query_condition.conditions).toHaveProperty("conditions");
      expect(payload.query_condition.conditions.conditions.filterType).toBe("group");
      // owner / lastEditedBy from store.state.userInfo.email (create path)
      expect(payload.owner).toBe(store.state.userInfo.email);
      expect(payload.lastEditedBy).toBe(store.state.userInfo.email);
      expect(payload.createdAt).toBeDefined();
      // uuid stripped
      expect(payload.uuid).toBeUndefined();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
    });
  });

  describe("update save path", () => {
    it.each([1, 30, 240])(
      "preserves a rule pending duration of %s seconds when editing",
      async (seconds) => {
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: {
            name: "pending_rule",
            stream_type: "metrics",
            stream_name: "up",
            is_real_time: false,
            pending_period_sec: seconds,
            query_condition: {
              type: "promql",
              promql: "up",
              promql_rule_mode: true,
              promql_multi_alert: true,
              promql_condition: null,
              sql: "",
              aggregation: null,
              conditions: null,
              vrl_function: "",
              multi_time_range: [],
            },
            trigger_condition: {
              period: 5,
              operator: ">=",
              frequency: 60,
              threshold: 1,
              silence: 0,
              frequency_type: "minutes",
              timezone: "UTC",
            },
            destinations: ["email"],
            context_attributes: {},
            description: "",
            row_template: "",
            row_template_type: "String",
            enabled: true,
          },
          destinations: [{ name: "email" }],
        });
        await flushPromises();
        expect(wrapper.vm.form.state.values.pending_period_sec).toBeCloseTo(seconds / 60);
        const payload = wrapper.vm.getAlertPayload();
        expect(payload.pending_period_sec).toBe(seconds);
        expect(payload.query_condition.promql_multi_alert).toBe(true);
      },
    );

    it("moves the response-only locked names into _ui, out of every save path", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "locked_alert",
          stream_type: "metrics",
          stream_name: "up",
          is_real_time: false,
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: null,
            sql: "",
            aggregation: null,
            conditions: null,
            vrl_function: "",
            multi_time_range: [],
          },
          trigger_condition: {
            period: 5,
            operator: ">=",
            frequency: 60,
            threshold: 1,
            silence: 0,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: [],
          oncall_team: "tm_sre",
          locked_target_names: { tm_sre: "Platform SRE" },
          context_attributes: {},
          description: "",
          row_template: "",
          row_template_type: "String",
          enabled: true,
        },
        destinations: [],
      });
      await flushPromises();

      const values = wrapper.vm.form.state.values;
      expect(values._ui.lockedTargetNames).toEqual({ tm_sre: "Platform SRE" });
      expect(values.locked_target_names).toBeUndefined();
      const payload = wrapper.vm.getAlertPayload();
      expect(payload.locked_target_names).toBeUndefined();
      expect(payload._ui).toBeUndefined();
      expect(payload.oncall_team).toBe("tm_sre");
    });

    // RBAC lists only the destinations this user may read. One they cannot read must
    // survive a list refresh (it shows as "Missing"), or saving would silently drop it.
    it("keeps a saved destination that the refreshed destinations list does not include", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "rbac_alert",
          stream_type: "metrics",
          stream_name: "up",
          is_real_time: false,
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: null,
            sql: "",
            aggregation: null,
            conditions: null,
            vrl_function: "",
            multi_time_range: [],
          },
          trigger_condition: {
            period: 5,
            operator: ">=",
            frequency: 60,
            threshold: 1,
            silence: 0,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["dest-a"],
          context_attributes: {},
          description: "",
          row_template: "",
          row_template_type: "String",
          enabled: true,
        },
        destinations: [],
      });
      await flushPromises();

      await wrapper.setProps({ destinations: [{ name: "dest-c" }] });
      await flushPromises();

      expect(wrapper.vm.form.state.values.destinations).toEqual(["dest-a"]);
      expect(wrapper.vm.getAlertPayload().destinations).toEqual(["dest-a"]);
    });

    it("updates an existing alert via update_by_alert_id (beingUpdated)", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_alert",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          query_condition: {
            type: "custom",
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              groupId: "g1",
              conditions: [],
            },
            sql: "",
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
          context_attributes: {},
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      const form = wrapper.vm.form;

      expect(wrapper.vm.beingUpdated).toBe(true);
      // edit-prefill seeded the form via form.reset
      expect(form.state.values.name).toBe("existing_alert");
      expect(form.state.values.destinations).toEqual(["email"]);

      await form.handleSubmit();
      await flushPromises();

      expect(form.state.isValid).toBe(true);
      expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();

      const payload = (alertsService.update_by_alert_id as any).mock.calls[0][1];
      expect(payload.is_real_time).toBe(false);
      expect(payload.trigger_condition.threshold).toBe(5);
      expect(payload.query_condition.conditions).toHaveProperty("version", 2);
      // update path stamps lastEditedBy + updatedAt
      expect(payload.lastEditedBy).toBe(store.state.userInfo.email);
      expect(payload.updatedAt).toBeDefined();
    });

    // An edit link without ?folder= (the test router has none) must not save into "default".
    it("saves an edit to the folder the loaded alert names, keeping its stored fields", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "filed_alert",
          folder_id: "f-pay",
          folder_name: "Payments",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          pending_period_sec: 90,
          query_condition: {
            type: "custom",
            conditions: {
              filterType: "group",
              logicalOperator: "AND",
              groupId: "g1",
              conditions: [],
            },
            sql: "",
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
            notify_on_warning: false,
          },
          destinations: ["email"],
          context_attributes: { team: "" },
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      expect(wrapper.vm.form.state.values.pending_period_sec).toBe(1.5);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls[0];
      expect(folder).toBe("f-pay");
      expect(payload.folder_id).toBe("f-pay");
      expect(payload).not.toHaveProperty("folder_name");
      expect(payload.pending_period_sec).toBe(90);
      expect(payload.trigger_condition.notify_on_warning).toBe(false);
      expect(payload.context_attributes).toEqual({ team: "" });
    });

    // The JSON editor sends its object as is, so it must hold seconds, the wire unit.
    it("round-trips a 90-second pending period through a JSON edit", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "filed_alert",
          folder_id: "f-pay",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: "false",
          pending_period_sec: 90,
          query_condition: {
            type: "sql",
            conditions: [],
            sql: 'SELECT count(*) AS n FROM "_rundata"',
            promql: "",
            aggregation: null,
            promql_condition: null,
            vrl_function: null,
            multi_time_range: [],
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
          context_attributes: {},
          enabled: true,
          description: "",
          row_template: "",
          row_template_type: "String",
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      expect(wrapper.vm.jsonEditorData.pending_period_sec).toBe(90);
      wrapper.vm.streams.logs = [{ name: "_rundata" }];

      await wrapper.vm.saveAlertJson(
        JSON.stringify({ ...wrapper.vm.jsonEditorData, description: "edited in JSON" }),
      );
      await flushPromises();

      expect(wrapper.vm.validationErrors).toEqual([]);
      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls.at(-1);
      expect(payload.pending_period_sec).toBe(90);
      expect(payload.description).toBe("edited in JSON");
      expect(folder).toBe("f-pay");
      expect(payload.folder_id).toBe("f-pay");
      // The form is seeded back in minutes, so a later form Save still sends 90.
      expect(wrapper.vm.form.state.values.pending_period_sec).toBe(1.5);
    });
  });

  // Two tabs on one alert: the second save must not silently undo the first.
  describe("edit conflicts", () => {
    const stored = (overrides: Record<string, any> = {}) => ({
      id: "alert-1",
      version: 1765000000000001,
      name: "existing_alert",
      stream_type: "logs",
      stream_name: "_rundata",
      is_real_time: "false",
      query_condition: {
        type: "custom",
        conditions: { filterType: "group", logicalOperator: "AND", groupId: "g1", conditions: [] },
        sql: "",
        promql: "",
        aggregation: null,
        promql_condition: null,
        vrl_function: null,
        multi_time_range: [],
      },
      trigger_condition: {
        period: 10,
        operator: ">=",
        frequency: 10,
        cron: "",
        threshold: 5,
        silence: 17,
        frequency_type: "minutes",
        timezone: "UTC",
      },
      destinations: ["email"],
      context_attributes: {},
      enabled: true,
      description: "",
      row_template: "",
      row_template_type: "String",
      ...overrides,
    });
    const conflict = {
      response: {
        status: 409,
        data: {
          code: 409,
          message: "This alert was changed since you opened it.",
          error_detail: "alert_edit_conflict",
        },
      },
    };

    it("sends the version it opened as If-Match and keeps it out of the form and payload", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      expect(wrapper.vm.form.state.values.version).toBeUndefined();
      expect(wrapper.vm.jsonEditorData.version).toBeUndefined();
      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, , version] = (alertsService.update_by_alert_id as any).mock.calls[0];
      expect(version).toBe('"1765000000000001"');
      expect(payload.version).toBeUndefined();
    });

    it("takes the version a save wrote, so a second save from this tab does not conflict", async () => {
      (alertsService.update_by_alert_id as any).mockResolvedValueOnce({
        data: { code: 200 },
        headers: { etag: '"1765000000000002"' },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(wrapper.vm.editVersion).toBe('"1765000000000002"');
    });

    /** Flips the header switch with the server at `before`, then saves; the switch moves it to …03. */
    const saveAfterSwitch = async (before: number) => {
      let stamp = before;
      vi.spyOn(alertsService, "get_by_alert_id").mockImplementation(
        async () => ({ data: { version: stamp } }) as any,
      );
      vi.mocked(alertsService.toggle_state_by_alert_id).mockImplementationOnce(async () => {
        stamp = 1765000000000003;
        return { data: { enabled: false } } as any;
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      await wrapper.vm.editHeader.toggleEnabled();
      await flushPromises();
      await wrapper.vm.form.handleSubmit();
      await flushPromises();
      const [, , , version] = (alertsService.update_by_alert_id as any).mock.calls[0];
      return { version };
    };

    it("re-reads the version after the header switch, so the next save does not conflict", async () => {
      const { version } = await saveAfterSwitch(1765000000000001);
      expect(version).toBe('"1765000000000003"');
    });

    it("keeps the opened version when someone else saved before the header switch, so Save reports it", async () => {
      const { version } = await saveAfterSwitch(1765000000000002);
      expect(version).toBe('"1765000000000001"');
    });

    it("on a conflict offers a reload that reopens the editor from the stored alert", async () => {
      (alertsService.update_by_alert_id as any).mockRejectedValueOnce(conflict);
      const reload = vi.fn();
      const location = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...location, reload },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      const discard = vi.spyOn(wrapper.vm.alertDraft, "discard");
      wrapper.vm.form.setFieldValue("trigger_condition.threshold", 999);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const shown = (toast as any).mock.calls.find(
        ([options]: any[]) => options.message === i18n.global.t("alerts.messages.editConflict"),
      )?.[0];
      expect(shown).toEqual(expect.objectContaining({ variant: "error", timeout: 0 }));
      expect(wrapper.vm.editVersion).toBe('"1765000000000001"');
      expect(reload).not.toHaveBeenCalled();

      shown.action.handler();

      expect(discard).toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
      Object.defineProperty(window, "location", { configurable: true, value: location });
    });

    it("keeps the plain error toast for a conflict that is not an edit conflict", async () => {
      (alertsService.update_by_alert_id as any).mockRejectedValueOnce({
        response: { status: 409, data: { code: 409, message: "Alert is the source of SLOs" } },
      });
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: stored(),
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Alert is the source of SLOs" }),
      );
      expect(toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: i18n.global.t("alerts.messages.editConflict") }),
      );
    });
  });

  // The right rail's Preview card holds the DATA preview for every non-composite
  // alert type; anomaly used to put its generated SQL there instead.
  describe("right-rail Preview card", () => {
    it("renders the anomaly data preview for an anomaly alert", async () => {
      wrapper = mountAlert();
      await flushPromises();

      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();

      expect(wrapper.findComponent({ name: "AnomalyDataPreview" }).exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
    });

    it("shows the would-have-fired estimate in the notify section for a real-time alert", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const backtests = () => wrapper.findAllComponents({ name: "AlertBacktest" });
      const inSection = (id: string) =>
        wrapper
          .find(`[data-test="add-alert-section-${id}"]`)
          .findComponent({ name: "AlertBacktest" })
          .exists();

      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      wrapper.vm.form.setFieldValue("is_real_time", "false");
      await flushPromises();
      wrapper.vm.$.provides[ALERT_FORM_CONTEXT_KEY].conditionWaits.value = null;
      await flushPromises();
      expect(backtests()).toHaveLength(1);
      expect(inSection("condition")).toBe(true);

      wrapper.vm.form.setFieldValue("is_real_time", "true");
      await flushPromises();
      expect(backtests()).toHaveLength(1);
      expect(inSection("notify")).toBe(true);
      expect(inSection("condition")).toBe(false);
    });

    it("holds the would-have-fired estimate while the condition is incomplete", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      wrapper.vm.form.setFieldValue("is_real_time", "false");
      await flushPromises();
      wrapper.vm.$.provides[ALERT_FORM_CONTEXT_KEY].conditionWaits.value = null;
      await flushPromises();
      expect(wrapper.findAllComponents({ name: "AlertBacktest" })).toHaveLength(1);

      wrapper.vm.$.provides[ALERT_FORM_CONTEXT_KEY].conditionWaits.value =
        "Pick a field and value in Where first";
      await flushPromises();
      expect(wrapper.findAllComponents({ name: "AlertBacktest" })).toHaveLength(0);
    });

    it("renders the scheduled data preview for a scheduled alert", async () => {
      wrapper = mountAlert();
      await flushPromises();

      wrapper.vm.form.setFieldValue("is_real_time", "false");
      wrapper.vm.form.setFieldValue("stream_name", "_rundata");
      await flushPromises();

      const preview = wrapper.findComponent({ name: "PreviewAlert" });
      expect(preview.exists()).toBe(true);
      expect(wrapper.findComponent({ name: "AnomalyDataPreview" }).exists()).toBe(false);
      wrapper.vm.activeFolderId = ["f-pay"];
      await flushPromises();
      expect(preview.attributes("folder") ?? preview.props("folder")).toBe("f-pay");
    });

    it("drops builder SQL that lands after a switch to PromQL", async () => {
      let answer: (v: unknown) => void = () => {};
      vi.mocked(alertsService.generate_sql).mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)) as any,
      );
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("stream_type", "metrics");
      form.setFieldValue("stream_name", "cpu");
      form.setFieldValue("query_condition.type", "custom");
      form.setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ filterType: "condition", column: "host", operator: "=", value: "a" }],
      });
      await vi.waitFor(() => expect(alertsService.generate_sql).toHaveBeenCalled(), {
        timeout: 3000,
      });

      form.setFieldValue("query_condition.type", "promql");
      await flushPromises();
      answer({ data: { sql: 'SELECT avg("value") FROM "cpu"' } });
      await flushPromises();

      expect(wrapper.vm.previewQuery).toBe("");
    });

    it.each([
      ["name", "cpu high"],
      ["description", "why it fires"],
      ["destinations", ["ops"]],
      ["template", "tpl"],
      ["row_template", "{host}"],
      ["trigger_condition.threshold", 25],
    ])("asks the server for no SQL when %s changes", async (field, value) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        wrapper = mountAlert();
        const form = wrapper.vm.form;
        form.setFieldValue("stream_name", "logs_a");
        form.setFieldValue("query_condition.conditions", {
          filterType: "group",
          logicalOperator: "AND",
          conditions: [{ filterType: "condition", column: "host", operator: "=", value: "a" }],
        });
        await vi.advanceTimersByTimeAsync(2000);
        await vi.waitFor(() => expect(alertsService.generate_sql).toHaveBeenCalled());
        await flushPromises();
        vi.mocked(alertsService.generate_sql).mockClear();

        form.setFieldValue(field, value);
        await vi.advanceTimersByTimeAsync(2000);
        expect(alertsService.generate_sql).not.toHaveBeenCalled();

        form.setFieldValue("query_condition.conditions.conditions.0.value", "b");
        await vi.advanceTimersByTimeAsync(2000);
        expect(alertsService.generate_sql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
    it.each([
      ["the SQL check fails", true, false],
      ["the preview run fails", false, true],
    ])("gives no verdict when %s", async (_, check, run) => {
      const queryFailed = ref(false);
      const PreviewAlert = defineComponent({
        name: "PreviewAlert",
        setup(_props, { expose }) {
          // As the real preview, a failed run withdraws its own verdict.
          const evaluationStatus = computed(() =>
            queryFailed.value ? null : { wouldTrigger: true, reason: "", count: 1000 },
          );
          expose({ evaluationStatus, queryFailed });
          return () => h("div");
        },
      });
      wrapper = mountAlert(
        {},
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, PreviewAlert },
          },
        },
      );
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      wrapper.vm.form.setFieldValue("query_condition.type", "sql");
      wrapper.vm.form.setFieldValue("query_condition.sql", 'SELECT nosuchcol FROM "app_logs"');
      await flushPromises();
      const verdict = () => wrapper.find('[data-test="add-alert-rail-verdict"]');
      expect(verdict().exists()).toBe(true);

      if (check) wrapper.vm.sqlQueryErrorMsg = "Search field not found";
      queryFailed.value = run;
      await flushPromises();

      expect(verdict().exists()).toBe(false);
    });
  });

  describe("anomaly save path", () => {
    it("saves via anomalyDetectionService.create with the anomaly_config payload", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      // Switch to anomaly mode first; the is_real_time watcher re-seeds
      // anomalyConfig from formData, so set the anomaly fields AFTER it settles.
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      // name/stream_type/stream_name are FORM fields in anomaly mode too (the
      // topbar binds all three), and useAlertForm's watcher copies them into
      // anomalyConfig for the payload. Drive them through the form like the real
      // UI does — writing anomalyConfig directly is the pre-migration dual-source
      // path, and that watcher fires on any of the three and rewrites all three,
      // so a direct write gets clobbered by the next form edit anyway.
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false; // no destination requirement
      wrapper.vm.anomalyConfig.query_mode = "filters";

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);

      const [orgId, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(orgId).toBe("default");
      expect(payload.alert_type).toBe("anomaly_detection");
      expect(payload.name).toBe("anom_alert");
      expect(payload.stream_name).toBe("_rundata");
      expect(payload.anomaly_config).toBeTruthy();
      expect(payload.anomaly_config.query_mode).toBe("filters");
      // Percentile mode: threshold on the wire, and the budget sent as an explicit
      // null rather than omitted. The update endpoint's `alert_budget_per_day` is a
      // double-Option, so an absent key means "leave as-is" and a stored budget
      // could never clear; create reads the same null as None, so one payload
      // shape serves both.
      expect(payload.anomaly_config.threshold).toBe(97);
      expect(payload.anomaly_config.alert_budget_per_day).toBeNull();
    });

    // B5: with notifications off the picker is hidden, so the stored override is cleared.
    it("sends a null template when notifications are off", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";
      wrapper.vm.anomalyConfig.template = "ops-card";

      await wrapper.vm.handleSave();
      await flushPromises();

      const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(payload.anomaly_config.template).toBeNull();
    });

    it.each([3.25, 4.234, "", "invalid", "Infinity", 0.5, 10.5])(
      "validates a real sensitivity draft %j before saving its payload",
      async (draft) => {
        wrapper = mountAlert(
          {},
          {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, AnomalyDetectionConfig: false, QueryEditor: true },
            },
          },
        );
        await flushPromises();
        const form = wrapper.vm.form;
        form.setFieldValue("is_real_time", "anomaly");
        await flushPromises();
        form.setFieldValue("name", "anom_alert");
        form.setFieldValue("stream_type", "logs");
        form.setFieldValue("stream_name", "_rundata");
        await flushPromises();
        wrapper.vm.anomalyConfig.alert_enabled = false;
        await wrapper.find('[data-test="anomaly-sensitivity-row-change"]').trigger("click");
        await wrapper.find('[data-test="anomaly-sensitivity-tier-4"]').trigger("click");
        await wrapper.find('[data-test="anomaly-sensitivity-level"] input').setValue(String(draft));
        await flushPromises();

        await wrapper.vm.handleSave();
        await flushPromises();

        if (typeof draft === "number" && draft >= 1 && draft <= 10) {
          expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);
          const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
          expect(payload.anomaly_config.band_width).toBe(draft);
          expect(typeof payload.anomaly_config.band_width).toBe("number");
        } else {
          expect(anomalyDetectionService.create).not.toHaveBeenCalled();
          expect(wrapper.find('[data-test="anomaly-sensitivity-error"]').text()).toBe(
            "Enter a band width from 1 to 10.",
          );
        }
      },
    );

    it("budget mode sends alert_budget_per_day and omits threshold — the API rejects both", async () => {
      // While a budget is set, `threshold` is controller-derived state; a
      // payload carrying both is rejected server-side.
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";
      wrapper.vm.anomalyConfig.alert_budget_per_day = 2;

      await wrapper.vm.handleSave();
      await flushPromises();

      const [, payload] = (anomalyDetectionService.create as any).mock.calls[0];
      expect(payload.anomaly_config.alert_budget_per_day).toBe(2);
      expect(payload.anomaly_config).not.toHaveProperty("threshold");
    });

    it("blocks anomaly save when the anomaly name is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      form.setFieldValue("name", "");
      await flushPromises();

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(anomalyDetectionService.create).not.toHaveBeenCalled();
    });

    // The blank name used to be an imperative toast inside saveAnomalyDetection,
    // which cannot paint a field — so the topbar stayed unhighlighted while the
    // toast said to fix the highlighted fields. The rule now lives in the schema
    // and routes to the topbar `name` field.
    it("surfaces the empty anomaly name on the name FIELD, not just a toast", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;

      form.setFieldValue("is_real_time", "anomaly");
      form.setFieldValue("name", "");
      await flushPromises();

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(form.state.isValid).toBe(false);
      expect(
        form.state.fieldMeta.name.errors.map((e: any) => (typeof e === "string" ? e : e?.message)),
      ).toContain("Anomaly name is required.");
      expect(anomalyDetectionService.create).not.toHaveBeenCalled();
    });
  });

  describe("sections layout", () => {
    afterEach(() => {
      breakpoint.lgUp!.value = true;
    });

    it.each([true, false])("the tiers are the same below lg and at lg (lg %s)", async (lg) => {
      breakpoint.lgUp!.value = lg;
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-section-condition-optional"]').exists()).toBe(
        true,
      );
      for (const section of ["condition", "notify"] as const) {
        expect(wrapper.vm.tiers.isExpanded(section)).toBe(false);
      }
      expect(wrapper.vm.tiers.isVisible("holdFor")).toBe(false);
    });

    it("section 4's Check every row holds only the interval; the look back sits on the condition", async () => {
      wrapper = mountAlert(
        {},
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, QueryConfig: false, AlertSettings: false },
          },
        },
      );
      await flushPromises();
      const row = wrapper.get('[data-test="add-alert-schedule-row"]');
      expect(row.find('[data-test="alert-check-every-input"]').exists()).toBe(true);
      expect(row.find('[data-test="alert-settings-period-input"]').exists()).toBe(false);
    });

    it.each([
      ["create", {}],
      ["edit", { isUpdated: true, modelValue: savedAlert() }],
    ])("%s puts the query before the limit", async (_mode, props) => {
      wrapper = mountAlert(props);
      await flushPromises();
      const slot = wrapper.get('[data-test="add-alert-query-condition-slot"]').element;
      const card = wrapper.get('[data-test="add-alert-query-card"]').element;
      expect(card.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("moves the preview under the condition step below lg and back beside it at lg", async () => {
      breakpoint.lgUp!.value = false;
      wrapper = mountAlert();
      await flushPromises();
      const inCondition = () =>
        wrapper.find('[data-test="add-alert-narrow-preview"] [data-test="add-alert-rail-content"]');
      expect(inCondition().exists()).toBe(true);
      expect(wrapper.get('[data-test="add-alert-rail"]').classes()).toContain("hidden");

      breakpoint.lgUp!.value = true;
      await flushPromises();
      expect(inCondition().exists()).toBe(false);
      expect(
        wrapper.find('[data-test="add-alert-rail"] [data-test="add-alert-rail-content"]').exists(),
      ).toBe(true);
    });

    it("fits the condition subtitle to scheduled, anomaly and composite, and finds anomaly settings by name", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const help = () =>
        wrapper
          .findAllComponents(AlertFormSection)
          .find((section) => section.props("id") === "condition")!
          .props("help");
      expect(help()).toBe(i18n.global.t("alerts.sections.condition.help"));

      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      expect(help()).toBe(i18n.global.t("alerts.sections.condition.helpAnomaly"));

      wrapper.vm.form.setFieldValue("is_real_time", "composite");
      await flushPromises();
      expect(help()).toBe(i18n.global.t("alerts.sections.condition.helpComposite"));
    });

    it("keeps Save the filled primary on every section", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const save = () => wrapper.findComponent('[data-test="add-alert-submit-btn"]');
      for (const section of ["watch", "notify"]) {
        wrapper.vm.activeSection = section;
        await flushPromises();
        expect(save().props("variant")).toBe("primary");
        expect(save().text()).not.toContain("Next");
      }
    });

    it.each([
      ["step by step", ["condition", "notify"]],
      ["by a jump that skips it", ["notify"]],
    ])("judges the preview once the user moves past the condition %s", async (_, path) => {
      // Every section sits below the view, so only the jumps here move the current one.
      const rects = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockReturnValue({ top: 10000 } as DOMRect);
      onTestFinished(() => rects.mockRestore());
      const PreviewAlert = defineComponent({
        name: "PreviewAlert",
        setup(_props, { expose }) {
          expose({ evaluationStatus: { wouldTrigger: true, reason: "", count: 3, grouped: true } });
          return () => h("div");
        },
      });
      wrapper = mountAlert(
        {},
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, PreviewAlert },
          },
        },
      );
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "k8s_logs");
      await flushPromises();
      const verdict = () => wrapper.find('[data-test="add-alert-rail-verdict"]');
      expect(verdict().exists()).toBe(false);
      for (const section of path) {
        wrapper.vm.activeSection = section;
        await flushPromises();
      }
      wrapper.vm.activeSection = "watch";
      await flushPromises();
      expect(verdict().exists()).toBe(true);
    });

    it("renders the three sections in order under the Alert Rules and Advanced tabs", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const ids = wrapper
        .findAll("[data-snap-section]")
        .map((el) => el.attributes("data-snap-section"));
      expect(ids).toEqual(["watch", "condition", "notify"]);
      expect(wrapper.find('[data-test="add-alert-tab-condition"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="add-alert-tab-advanced"]').exists()).toBe(true);
    });

    it.each([
      ["true", ["watch", "notify"]],
      ["composite", ["watch", "condition", "notify"]],
    ])(
      "a %s alert's sections: real time skips step 2, composite says its schedule in one sentence",
      async (type, expected) => {
        wrapper = mountAlert();
        await flushPromises();
        wrapper.vm.onAlertTypeChange(type);
        await flushPromises();
        const ids = wrapper
          .findAll("[data-snap-section]")
          .map((el) => el.attributes("data-snap-section"));
        expect(ids).toEqual(expected);
        const condition = wrapper.get('[data-test="add-alert-section-condition"]');
        expect(condition.find('[data-test="add-alert-schedule-note"]').exists()).toBe(
          type === "composite",
        );
      },
    );

    it("asks the alert type first, because it decides the fields that follow", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const tabs = '[data-test="add-alert-type-tabs"]';
      expect(wrapper.find(`[data-test="add-alert-section-watch"] ${tabs}`).exists()).toBe(true);
      expect(wrapper.find(`[data-test="add-alert-section-condition"] ${tabs}`).exists()).toBe(
        false,
      );
    });

    it.each([
      ["false", "alerts.scheduled", "alerts.sections.typeHelp.scheduled"],
      ["true", "alerts.realTime", "alerts.sections.typeHelp.realtime"],
    ])(
      "names alert type %s by its short name and says what it does in a tooltip",
      async (id, label, help) => {
        wrapper = mountAlert();
        await flushPromises();
        const item = wrapper
          .findAllComponents(OToggleGroupItem)
          .find((candidate) => candidate.props("value") === id)!;
        expect(item.text()).toContain(i18n.global.t(label));
        expect(item.props("tooltip")).toBe(i18n.global.t(help));
      },
    );

    it.each([
      ["false", "alerts.sections.condition.help"],
      ["composite", "alerts.sections.condition.helpComposite"],
    ])("step 2's help fits a %s alert, with no count for real time", async (mode, key) => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("is_real_time", mode);
      await flushPromises();
      expect(wrapper.vm.conditionHelp).toBe(i18n.global.t(key));
    });

    it("keeps the rail to the chart and verdict; the alert reads back in section 5 only", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "k8s_logs");
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-rail-sentence"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="add-alert-read-back"]').exists()).toBe(false);
    });

    it("folds the rare condition settings into one Optional Settings group that expands in place", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const group = () => wrapper.find('[data-test="add-alert-section-condition-optional"]');
      const toggle = () => wrapper.get('[data-test="add-alert-section-condition-optional-toggle"]');
      expect(wrapper.vm.optionalItems.condition).toEqual([
        "holdFor",
        "warning",
        "cooldown",
        "keepFiring",
      ]);
      expect(group().exists()).toBe(true);
      expect(
        wrapper.find('[data-test="add-alert-section-condition-optional-summary"]').exists(),
      ).toBe(true);
      expect(wrapper.vm.tiers.isVisible("holdFor")).toBe(false);

      await toggle().trigger("click");
      expect(toggle().attributes("aria-expanded")).toBe("true");
      expect(wrapper.vm.tiers.isVisible("holdFor")).toBe(true);
      expect(wrapper.vm.tiers.isVisible("warning")).toBe(false);

      await toggle().trigger("click");
      expect(wrapper.vm.tiers.isVisible("holdFor")).toBe(false);
    });

    it("shows a rare setting that holds a value", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("pending_period_sec", 5);
      await flushPromises();
      expect(wrapper.vm.tiers.isVisible("holdFor")).toBe(true);
    });

    it("keeps the message settings, tags and priority on the Advanced tab", async () => {
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.vm.tiers.advancedRows("message")).toEqual(
        expect.arrayContaining(["template", "variables", "description"]),
      );
      expect(wrapper.vm.tiers.advancedRows("organize")).toEqual(["tags", "priority"]);
      expect(wrapper.vm.optionalItems.notify).toEqual(["recovery", "warningDestinations"]);
      await wrapper.get('[data-test="add-alert-tab-advanced"]').trigger("click");
      await flushPromises();
      expect(wrapper.vm.formTab).toBe("advanced");
      expect(wrapper.find('[data-test="add-alert-advanced-slot-template"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="add-alert-advanced-slot-tags"]').exists()).toBe(true);
    });

    it("reveals just the setting a jump opens, and its group", async () => {
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.vm.tiers.isVisible("keepFiring")).toBe(false);
      await wrapper.vm.$.provides[ALERT_FORM_CONTEXT_KEY].openSetting("keepFiring");
      await flushPromises();
      expect(wrapper.vm.tiers.isRevealed("keepFiring")).toBe(true);
      expect(wrapper.vm.tiers.isRevealed("holdFor")).toBe(false);
      expect(wrapper.vm.tiers.isExpanded("condition")).toBe(true);
    });
  });

  describe("edit header and tucked settings", () => {
    it("keeps a header Disable through the next Save and does not count it as unsaved", async () => {
      wrapper = mountAlert({ isUpdated: true, modelValue: savedAlert() });
      await flushPromises();
      document.dispatchEvent(new Event("pointerdown"));

      await wrapper.vm.editHeader.toggleEnabled();
      await flushPromises();

      expect(alertsService.toggle_state_by_alert_id).toHaveBeenCalledWith(
        expect.any(String),
        "alert-1",
        false,
        expect.anything(),
      );
      expect(wrapper.vm.editHeader.enabled.value).toBe(false);
      expect(wrapper.vm.editHeader.state.value).toEqual({ kind: "disabled" });
      expect(wrapper.vm.form.state.values.enabled).toBe(false);
      expect(wrapper.vm.getAlertPayload().enabled).toBe(false);
      expect(wrapper.vm.unsavedChanges.map((c: { path: string }) => c.path)).not.toContain(
        "enabled",
      );
    });

    describe("measure switched to event count", () => {
      const measureAlert = () =>
        savedAlert({
          stream_type: "metrics",
          query_condition: {
            ...savedAlert().query_condition,
            aggregation: {
              function: "avg",
              group_by: [],
              having: { column: "field2", operator: ">=", value: 90 },
            },
          },
        });
      const mountWithQuery = async () => {
        wrapper = mountAlert(
          { isUpdated: true, modelValue: measureAlert() },
          {
            attachTo: document.body,
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, QueryConfig: false },
            },
          },
        );
        await flushPromises();
        document.dispatchEvent(new Event("pointerdown"));
        await flushPromises();
      };
      const pickEventCount = async () => {
        wrapper
          .findComponent({ name: "Step2QueryConfig" })
          .findAllComponents({ name: "OSelect" })
          .find((c: any) => c.props("modelValue") === "avg")!
          .vm.$emit("update:modelValue", "total_events");
        await flushPromises();
      };
      const savedMeasure = { function: "avg", having: { column: "field2", value: 90 } };

      it("counts the switch as an unsaved change", async () => {
        await mountWithQuery();
        await pickEventCount();
        expect(wrapper.vm.getAlertPayload().query_condition.aggregation).toBeNull();
        expect(wrapper.vm.unsavedChanges).toEqual([
          { path: "aggregation_enabled", before: true, after: false },
        ]);
      });

      it("Discard brings the saved measure back and drops the autosaved draft", async () => {
        await mountWithQuery();
        await pickEventCount();
        const discardDraft = vi.spyOn(wrapper.vm.alertDraft, "discard");
        await wrapper.vm.discardChanges();
        expect(discardDraft).toHaveBeenCalledOnce();
        await flushPromises();
        expect(wrapper.vm.isAggregationEnabled).toBe(true);
        expect(wrapper.vm.getAlertPayload().query_condition.aggregation).toMatchObject(
          savedMeasure,
        );
        expect(wrapper.vm.unsavedChanges).toEqual([]);
      });

      it("a header Disable before Discard keeps the saved measure as the baseline", async () => {
        await mountWithQuery();
        await pickEventCount();
        wrapper.vm.form.setFieldValue("description", "an unsaved edit");
        await flushPromises();
        await wrapper.vm.editHeader.toggleEnabled();
        await flushPromises();
        await wrapper.vm.discardChanges();
        await flushPromises();
        expect(wrapper.vm.form.state.values.enabled).toBe(false);
        expect(wrapper.vm.getAlertPayload().query_condition.aggregation).toMatchObject(
          savedMeasure,
        );
      });
    });

    it.each([
      ["holdFor", { pending_period_sec: 300 }, ["pending_period_sec", 0]],
      ["holdFor", { pending_period_sec: 300 }, ["pending_period_sec", -5]],
      ["recovery", { notify_on_recovery: true }, ["notify_on_recovery", false]],
      [
        "warningDestinations",
        { warning_destinations: ["team-slack"] },
        ["warning_destinations", []],
      ],
      ["tags", { tags: ["payments"] }, ["tags", []]],
    ] as const)(
      "keeps %s on screen once its value is cleared",
      async (id, loaded, [field, cleared]) => {
        wrapper = mountAlert({ isUpdated: true, modelValue: savedAlert(loaded) });
        await flushPromises();
        expect(wrapper.vm.tiers.isVisible(id)).toBe(true);

        wrapper.vm.form.setFieldValue(field, cleared);
        await flushPromises();

        expect(wrapper.vm.tiers.isVisible(id)).toBe(true);
      },
    );

    it("shows a loaded alert's warning destinations in Who to tell's Optional Settings", async () => {
      wrapper = mountAlert(
        { isUpdated: true, modelValue: savedAlert({ warning_destinations: ["team-slack"] }) },
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, AlertSettings: false },
          },
        },
      );
      await flushPromises();
      const group = wrapper.find('[data-test="add-alert-section-notify-optional"]');
      expect(group.find('[data-test="warning-alert-destinations-select"]').exists()).toBe(true);
    });

    it("keeps a negative hold-for and its error on screen, and flags the section", async () => {
      wrapper = mountAlert(
        { isUpdated: true, modelValue: savedAlert({ pending_period_sec: 300 }) },
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, AlertSettings: false },
          },
        },
      );
      await flushPromises();
      const row = () => wrapper.find('[data-test="alert-settings-pending-period-input"]');
      expect(row().exists()).toBe(true);

      await row().find("input").setValue("-5");
      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(row().exists()).toBe(true);
      expect(wrapper.find('[data-test="alert-settings-pending-period-error"]').text()).not.toBe("");
      expect(wrapper.find('[data-test="add-alert-section-condition-errors"]').exists()).toBe(true);
      expect(wrapper.get('[data-test="add-alert-save-reason"]').text()).toContain(
        i18n.global.t("alerts.sections.condition.title"),
      );
      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
    });

    it("can focus hold-for after it appears", async () => {
      breakpoint.lgUp.value = false;
      wrapper = mountAlert(
        { isUpdated: true, modelValue: savedAlert({ pending_period_sec: 0 }) },
        {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, AlertSettings: false },
          },
        },
      );
      await flushPromises();
      expect(wrapper.find('[data-test="alert-settings-pending-period-input"]').exists()).toBe(
        false,
      );
      wrapper.vm.form.setFieldValue("pending_period_sec", 300);
      await flushPromises();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      wrapper.vm.focusManager.focusField("pending_period");

      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("not registered"));
      warn.mockRestore();
      breakpoint.lgUp.value = true;
    });

    it("moves focus to the picked section's heading", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection("notify");
      await flushPromises();
      expect(focusedTestId()).toBe("add-alert-section-notify-title");
    });

    it("gives a real-time alert a plain note instead of a verdict", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      wrapper.vm.form.setFieldValue("is_real_time", "true");
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-rail-verdict"]').text()).toBe(
        "Fires on each matching event.",
      );
    });
  });

  describe("section 1: what to watch", () => {
    afterEach(async () => {
      store.state.zoConfig.custom_hide_menus = "";
      await router.replace({ query: {} });
    });

    it("stream type is a dropdown that feeds the stream list", async () => {
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-stream-type-cards"]').exists()).toBe(false);
      const select = wrapper
        .findAllComponents(OSelect)
        .find((c: any) => c.attributes("data-test") === "add-alert-stream-type-select-dropdown");
      getStreamsMock.mockClear();
      select.vm.$emit("update:model-value", "metrics");
      await flushPromises();
      expect(wrapper.vm.form.state.values.stream_type).toBe("metrics");
      expect(getStreamsMock).toHaveBeenCalledWith("metrics", false);
    });

    it.each([
      ["create", {}, "", true],
      ["edit", { isUpdated: true, modelValue: savedAlert() }, "", false],
      ["create with the library hidden", {}, "alertLibrary", false],
    ])("the Alert Library link on %s opens the library drawer", async (_, props, hidden, shown) => {
      store.state.zoConfig.custom_hide_menus = hidden;
      wrapper = mountAlert(props);
      await flushPromises();
      const link = wrapper.find('[data-test="add-alert-library-link"]');
      expect(link.exists()).toBe(shown);
      if (!shown) return;
      expect(wrapper.vm.libraryOpen).toBe(false);
      await link.trigger("click");
      expect(wrapper.vm.libraryOpen).toBe(true);
    });

    it("the library button counts the entries the drawer lists for the picked stream", async () => {
      const entry = (id: string, stream: string) => ({ id, stream, stream_type: "logs" });
      readinessOverride.ready = ref([entry("a", "app"), entry("b", "app"), entry("c", "other")]);
      onTestFinished(() => (readinessOverride.ready = null));
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_type", "logs");
      wrapper.vm.form.setFieldValue("stream_name", "app");
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-library-link"]').text()).toContain("(2)");
    });

    it("Apply to Form keeps the folder chosen in the header", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      onTestFinished(() => push.mockRestore());
      wrapper.vm.activeFolderId = "folder_x";
      await flushPromises();
      wrapper.vm.pickFromLibrary({
        version: 1,
        source: "library",
        sourceLabel: "x",
        streamType: "logs",
        streamName: "app",
        queryType: "sql",
        sql: "SELECT 1",
        warnings: [],
      });
      expect(push.mock.calls[0][0].query.folder).toBe("folder_x");
    });

    it("the library drawer is scoped to the picked stream", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app");
      wrapper.vm.form.setFieldValue("stream_type", "logs");
      await flushPromises();
      expect(wrapper.vm.libraryScope).toEqual({
        kind: "stream",
        streamType: "logs",
        streamName: "app",
      });
    });

    it("a blank new alert still opens on the sentence view", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      wrapper.vm.form.setFieldValue("stream_type", "logs");
      await flushPromises();
      expect(wrapper.vm.defaultIntent).toBe("countWhere");
      expect(wrapper.find('[data-test="add-alert-intent-sentence"]').exists()).toBe(true);
    });

    describe("the chips follow Alert Type", () => {
      const chip = (id: string) => wrapper.find(`[data-test="add-alert-intent-${id}"]`);
      const pickType = async (value: string) => {
        await wrapper.find(`[data-test="add-alert-type-tab-${value}"]`).trigger("click");
        await flushPromises();
      };
      const leaves = () =>
        wrapper.vm.form.state.values.query_condition.conditions.conditions.map((c: any) => [
          c.column,
          c.value,
        ]);
      const openLogs = async () => {
        wrapper = mountAlert();
        await flushPromises();
        wrapper.vm.form.setFieldValue("stream_type", "logs");
        wrapper.vm.form.setFieldValue("stream_name", "app_logs");
        await flushPromises();
      };

      const openMetric = async (type: string) => {
        // The real builder: it writes the measure a new metric alert opens on.
        wrapper = mountAlert(
          {},
          {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, QueryConfig: false },
            },
          },
        );
        await flushPromises();
        await wrapper.vm.onStreamTypeChange("metrics");
        await flushPromises();
        wrapper.vm.schemaList = [{ name: "cpu", metrics_meta: { metric_type: type } }];
        wrapper.vm.form.setFieldValue("stream_name", "cpu");
        await flushPromises();
      };

      it("a gauge opens on above a value, and keeps its limit when the function changes", async () => {
        await openMetric("gauge");
        expect(wrapper.vm.intentActive).toBe("metricAbove");
        expect(chip("metricAbove").attributes("aria-pressed")).toBe("true");
        expect(wrapper.find('[data-test="add-alert-intent-slot-threshold-input"]').exists()).toBe(
          true,
        );
        wrapper.vm.form.setFieldValue("query_condition.aggregation.having.value", 80);
        const fill = buildMetricFill(
          "metricAbove",
          { metric: "cpu", agg: "max" },
          { periodMinutes: 10 },
        );
        await wrapper.vm.applyIntent({ fill, label: "Above" });
        await flushPromises();
        expect(wrapper.vm.form.state.values.query_condition.aggregation).toMatchObject({
          function: "max",
          having: { value: 80 },
        });
      });

      it("a counter opens on above a value once its rate query is written", async () => {
        await openMetric("counter");
        wrapper.vm.form.setFieldValue("query_condition.type", "promql");
        wrapper.vm.form.setFieldValue("query_condition.promql", "rate(cpu[10m])");
        await flushPromises();
        expect(wrapper.vm.defaultIntent).toBe("metricAbove");
        wrapper.vm.form.setFieldValue("query_condition.promql", "max(cpu)");
        await flushPromises();
        expect(wrapper.vm.defaultIntent).toBeNull();
      });

      it("a Realtime metric has no starter, so Build It Myself is picked", async () => {
        await openMetric("gauge");
        await pickType("true");
        expect(wrapper.vm.intentActive).toBeNull();
        expect(
          wrapper.find('[data-test="add-alert-start-from-scratch"]').attributes("aria-pressed"),
        ).toBe("true");
      });

      it("Anomaly measures what its picked chip says, for either stream type", async () => {
        await openLogs();
        wrapper.vm.onAlertTypePick("anomaly");
        await flushPromises();
        expect(wrapper.vm.intentActive).toBe("unusualVolume");
        await wrapper.vm.onStreamTypeChange("metrics");
        wrapper.vm.form.setFieldValue("stream_name", "cpu");
        await flushPromises();
        expect(wrapper.vm.anomalyConfig).toMatchObject({
          detection_function: "avg",
          detection_function_field: "value",
        });
        expect(wrapper.vm.intentActive).toBe("unusualChange");
        await wrapper.vm.onStreamTypeChange("logs");
        wrapper.vm.form.setFieldValue("stream_name", "app_logs");
        await flushPromises();
        expect(wrapper.vm.anomalyConfig.detection_function).toBe("count");
        expect(wrapper.vm.intentActive).toBe("unusualVolume");
      });

      it("leaves an anomaly measure the user chose alone when the stream type changes", async () => {
        await openLogs();
        wrapper.vm.onAlertTypePick("anomaly");
        await flushPromises();
        wrapper.vm.anomalyConfig = {
          ...wrapper.vm.anomalyConfig,
          detection_function: "max",
          detection_function_field: "took",
        };
        await wrapper.vm.onStreamTypeChange("metrics");
        await flushPromises();
        expect(wrapper.vm.anomalyConfig.detection_function).toBe("max");
      });

      it("Realtime offers Each event alone, already picked, and no SQL", async () => {
        await openLogs();
        await pickType("true");
        expect(wrapper.vm.intentActive).toBe("anyEvent");
        expect(chip("anyEvent").attributes("aria-pressed")).toBe("true");
        for (const id of ["countWhere", "percentile", "compareLastWeek"])
          expect(chip(id).exists()).toBe(false);
        expect(wrapper.find('[data-test="add-alert-show-sql-toggle"]').exists()).toBe(false);
        await pickType("false");
        expect(wrapper.vm.intentActive).toBe("countWhere");
        expect(chip("percentile").exists()).toBe(true);
      });

      it("moves a picked Count events to Each event and back, with its filter", async () => {
        await openLogs();
        const slots = { field: "level", values: ["error"] };
        Object.assign(useIntentState(wrapper.vm.form).slots, slots);
        const fill = buildEventFill("countWhere", slots, { stream: "app_logs", id: () => "g1" });
        await wrapper.vm.applyIntent({ fill, label: "Count" });
        await flushPromises();

        await pickType("true");
        expect(wrapper.vm.form.state.values.is_real_time).toBe("true");
        expect(wrapper.vm.intentActive).toBe("anyEvent");
        expect(chip("countWhere").exists()).toBe(false);
        expect(leaves()).toEqual([["level", "error"]]);

        await pickType("false");
        expect(wrapper.vm.form.state.values.is_real_time).toBe("false");
        expect(wrapper.vm.intentActive).toBe("countWhere");
        expect(leaves()).toEqual([["level", "error"]]);
      });

      it("a chip that has its filter does not wait for fields that never loaded", async () => {
        await openLogs();
        const slots = { field: "level", values: ["error"] };
        Object.assign(useIntentState(wrapper.vm.form).slots, slots);
        const fill = buildEventFill("countWhere", slots, { stream: "app_logs", id: () => "g1" });
        await wrapper.vm.applyIntent({ fill, label: "Count" });
        await flushPromises();
        getStreamMock.mockImplementation(() => new Promise(() => {}));
        onTestFinished(() => {
          getStreamMock.mockReset();
          getStreamMock.mockResolvedValue(STREAM_SCHEMA);
        });
        await pickType("true");
        expect(wrapper.vm.pendingIntent).toBeNull();
        expect(leaves()).toEqual([["level", "error"]]);
      });

      it("a pressed Each event sets Realtime at once, before a value is picked", async () => {
        await openLogs();
        await wrapper.vm.onIntentPending({ intent: "anyEvent" });
        await flushPromises();
        expect(wrapper.vm.form.state.values.is_real_time).toBe("true");
        expect(wrapper.vm.intentActive).toBe("anyEvent");
      });
    });

    describe("what a starter wrote is what Save sends", () => {
      const event = (intent: any, slots: any, stream = "app_logs") =>
        buildEventFill(intent, slots, { stream, id: () => "g" });
      const open = async (streamType = "logs", metricType = "gauge") => {
        wrapper = mountAlert(
          {},
          {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, QueryConfig: false },
            },
          },
        );
        await flushPromises();
        if (streamType === "metrics") {
          await wrapper.vm.onStreamTypeChange("metrics");
          await flushPromises();
          wrapper.vm.schemaList = [{ name: "cpu", metrics_meta: { metric_type: metricType } }];
        }
        wrapper.vm.form.setFieldValue("stream_name", streamType === "metrics" ? "cpu" : "app_logs");
        wrapper.vm.form.setFieldValue("name", "a1");
        await flushPromises();
      };
      const apply = async (fill: any) => {
        await wrapper.vm.applyIntent({ fill, label: "x" });
        await flushPromises();
      };
      const scratch = async () => {
        wrapper.vm.startFromScratch();
        await flushPromises();
      };
      const set = (path: string, value: unknown) => wrapper.vm.form.setFieldValue(path, value);
      const body = async () => {
        await wrapper.vm.form.handleSubmit();
        await flushPromises();
        return vi.mocked(alertsService.create_by_alert_id).mock.calls[0]?.[1] as any;
      };

      it("Build It Myself keeps the starter's filter, function, field and limit", async () => {
        await open();
        await apply(event("percentile", { measure: "field2" }));
        set("query_condition.aggregation.having.value", 900);
        await scratch();
        expect(wrapper.vm.step2Ref.selectedFunction).toBe("p95");
        expect((await body()).query_condition.aggregation).toMatchObject({
          function: "p95",
          having: { column: "field2", operator: ">", value: 900 },
        });
      });

      it("Build It Myself after a comparison keeps its query in the SQL editor", async () => {
        await open();
        await apply(event("percentile", { measure: "field2" }));
        const fill = event("compareLastWeek", { field: "field1", values: ["error"] });
        await apply(fill);
        await scratch();
        expect(wrapper.vm.form.state.values.query_condition).toMatchObject({
          type: "sql",
          sql: fill.values["query_condition.sql"],
        });
        expect(wrapper.vm.step2Ref.localTab).toBe("sql");
      });

      it.each(["Build It Myself", "the Filters tab"])(
        "a counter's rate, then %s: the function shown is the one saved",
        async (way) => {
          await open("metrics", "counter");
          await apply(
            buildMetricFill(
              "metricAbove",
              { metric: "cpu", counter: true, groups: ["field1"] },
              { periodMinutes: 30 },
            ),
          );
          set("query_condition.promql_condition.value", 5);
          if (way === "Build It Myself") await scratch();
          else {
            wrapper.vm.step2Ref.updateTab("custom");
            await flushPromises();
          }
          set("query_condition.aggregation.having.column", "value");
          const shown = wrapper.vm.step2Ref.selectedFunction;
          expect(shown).toBe("avg");
          expect(wrapper.vm.isAggregationEnabled).toBe(true);
          expect(wrapper.vm.getAlertPayload().query_condition.aggregation.function).toBe(shown);
        },
      );

      it("a PromQL starter keeps the series limit when its sentence changes", async () => {
        await open("metrics", "counter");
        const rate = (periodMinutes: number) =>
          buildMetricFill("metricAbove", { metric: "cpu", counter: true }, { periodMinutes });
        await apply(rate(10));
        set("trigger_condition.threshold", 5);
        await apply(rate(30));
        await apply(rate(60));
        expect(wrapper.vm.form.state.values.trigger_condition.threshold).toBe(5);
      });

      it("removing the group keeps the limit typed for it", async () => {
        await open();
        const slots = { field: "field1", values: ["error"] };
        Object.assign(useIntentState(wrapper.vm.form).slots, slots);
        await apply(event("countWhere", slots));
        set("trigger_condition.threshold", 50);
        await apply(event("countWhere", { ...slots, groups: ["field2"] }));
        await apply(event("countWhere", { ...slots, groups: [] }));
        expect((await body()).trigger_condition.threshold).toBe(50);
      });

      it("a limit typed before any pick is there again after a look at another starter", async () => {
        await open();
        set("trigger_condition.threshold", 50);
        await apply(event("percentile", { measure: "field2" }));
        await apply(event("countWhere", { field: "field1", values: ["error"] }));
        expect(wrapper.vm.getAlertPayload().trigger_condition.threshold).toBe(50);
      });

      it("clearing the past window also drops the comparison's function", async () => {
        await open();
        await apply(event("compareLastWeek", { field: "field1", values: ["error"] }));
        wrapper.vm.clearMultiWindows();
        expect(wrapper.vm.form.state.values.query_condition.vrl_function).toBeNull();
        set("query_condition.vrl_function", ".a = 1");
        wrapper.vm.clearMultiWindows();
        expect(wrapper.vm.form.state.values.query_condition.vrl_function).toBe(".a = 1");
      });

      it("a comparison nobody edited follows each new stream, and edited SQL stays", async () => {
        await open();
        const slots = { field: "field1", values: ["error"] };
        await apply(event("compareLastWeek", slots));
        const sql = () => wrapper.vm.form.state.values.query_condition.sql;
        for (const stream of ["other_logs", "third_logs"]) {
          set("stream_name", stream);
          await flushPromises();
          expect(sql()).toBe(event("compareLastWeek", slots, stream).values["query_condition.sql"]);
        }
        set("query_condition.sql", `${sql()} WHERE a = 1`);
        set("stream_name", "app_logs");
        await flushPromises();
        expect(sql()).toContain('FROM "third_logs" WHERE a = 1');
      });

      describe("another stream keeps the picked chip", () => {
        const pickStream = async (stream: string) => {
          wrapper
            .findAllComponents({ name: "OSelect" })
            .find((c: any) => c.vm.$attrs["data-test"] === "add-alert-stream-name-select-dropdown")!
            .vm.$emit("update:modelValue", stream);
          await flushPromises();
        };
        const pressed = (id: string) =>
          wrapper.find(`[data-test="add-alert-intent-${id}"]`).attributes("aria-pressed");
        const query = () => wrapper.vm.form.state.values.query_condition;

        it.each([
          ["percentile", { measure: "field2" }],
          ["countWhere", { field: "field1", values: ["error"], groups: ["field2"] }],
          ["compareLastWeek", { field: "field1", values: ["error"] }],
          ["anyEvent", { field: "field1", values: ["error"] }],
        ])("%s on logs", async (id, slots) => {
          await open();
          await apply(event(id, slots));
          await pickStream("other_logs");
          expect(wrapper.vm.form.state.values.stream_name).toBe("other_logs");
          await vi.waitFor(() => expect(wrapper.vm.intentActive).toBe(id));
          expect(pressed(id)).toBe("true");
          expect(wrapper.vm.showsSentence).toBe(true);
        });

        it.each([
          ["percentile", {}],
          ["metricAbove", { agg: "max" }],
          ["ratio", { label: "status", values: ["500"] }],
        ])("%s on a metric", async (id: any, slots) => {
          await open("metrics");
          wrapper.vm.schemaList = ["cpu", "mem"].map((name) => ({
            name,
            metrics_meta: { metric_type: "gauge" },
          }));
          await apply(buildMetricFill(id, { metric: "cpu", ...slots }, { periodMinutes: 10 }));
          await pickStream("mem");
          await vi.waitFor(() => expect(wrapper.vm.intentActive).toBe(id));
          expect(pressed(id)).toBe("true");
        });

        it("reads a histogram's percentile from its buckets, once its fields have loaded", async () => {
          await open("metrics");
          await apply(buildMetricFill("percentile", { metric: "cpu" }, { periodMinutes: 10 }));
          const waiting: ((stream: unknown) => void)[] = [];
          getStreamMock.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
          onTestFinished(() => {
            getStreamMock.mockReset();
            getStreamMock.mockResolvedValue(STREAM_SCHEMA);
          });
          await pickStream("latency_bucket");
          expect(pressed("percentile")).toBe("true");
          expect(wrapper.vm.appliedIntent).toBeNull();
          waiting.forEach((answer) => answer({ schema: [{ name: "le", type: "Utf8" }] }));
          await vi.waitFor(() =>
            expect(query().promql).toContain("histogram_quantile(0.95, sum by (le)"),
          );
          expect(query().promql).toContain("latency_bucket");
        });

        it("a stream whose fields fail to load is not read with the last stream's fields", async () => {
          await open("metrics");
          getStreamMock.mockResolvedValue({ schema: [{ name: "le", type: "Utf8" }] });
          onTestFinished(() => {
            getStreamMock.mockReset();
            getStreamMock.mockResolvedValue(STREAM_SCHEMA);
          });
          await pickStream("latency_bucket");
          await apply(
            buildMetricFill(
              "percentile",
              { metric: "latency_bucket", bucket: true },
              { periodMinutes: 10 },
            ),
          );
          getStreamMock.mockImplementation(() => Promise.reject(new Error("down")));
          set("stream_name", "mem");
          await wrapper.vm.onStreamPick("mem").catch(() => undefined);
          await flushPromises();
          // Whether it is a histogram is unknown, so the chip waits and nothing can be saved for it.
          expect(pressed("percentile")).toBe("true");
          expect(wrapper.vm.appliedIntent).toBeNull();
          expect(wrapper.vm.pendingIntent).toBe("percentile");
          await wrapper.get('[data-test="add-alert-submit-btn"]').trigger("click");
          await flushPromises();
          expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
          expect(wrapper.find('[data-test="add-alert-preview-intent-pending"]').text()).toContain(
            "Could not load the labels of mem",
          );
          // A press while the fields still fail writes nothing, and neither does a pick in the sentence.
          const press = async () => {
            await wrapper.get('[data-test="add-alert-intent-percentile"]').trigger("click");
            await flushPromises();
          };
          await press();
          wrapper
            .findComponent('[data-test="add-alert-intent-slot-group"]')
            .vm.$emit("update:modelValue", ["host"]);
          await flushPromises();
          expect(wrapper.vm.appliedIntent).toBeNull();
          expect(wrapper.vm.pendingIntent).toBe("percentile");
          // Once they load, the same press reads the metric as the histogram it is.
          getStreamMock.mockResolvedValue({ schema: [{ name: "le", type: "Utf8" }] });
          await press();
          await vi.waitFor(() => expect(wrapper.vm.appliedIntent?.fill.intent).toBe("percentile"));
          expect(query().promql).toContain("histogram_quantile(0.95");
          expect(wrapper.vm.pendingIntent).toBeNull();
        });

        it.each([
          ["its fields load", true],
          ["its fields fail", false],
        ])(
          "a gauge's percentile survives the counter default of a histogram when %s",
          async (_, loads) => {
            await open("metrics");
            const meta = (name: string, metric_type: string) => ({
              name,
              metrics_meta: { metric_type },
            });
            wrapper.vm.schemaList = [meta("cpu", "gauge"), meta("latency_bucket", "counter")];
            await apply(buildMetricFill("percentile", { metric: "cpu" }, { periodMinutes: 10 }));
            onTestFinished(() => {
              getStreamMock.mockReset();
              getStreamMock.mockResolvedValue(STREAM_SCHEMA);
            });
            getStreamMock.mockImplementation(
              async (name: string, _type: string, schema: boolean) => {
                if (!schema) return meta(name, "counter");
                await new Promise((resolve) => setTimeout(resolve, 20));
                if (!loads) throw new Error("down");
                return { ...meta(name, "counter"), schema: [{ name: "le", type: "Utf8" }] };
              },
            );
            set("stream_name", "latency_bucket");
            await wrapper.vm.onStreamPick("latency_bucket").catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, 50));
            await flushPromises();
            expect(pressed("percentile")).toBe("true");
            if (loads) expect(query().promql).toContain("histogram_quantile(0.95");
            else expect(wrapper.vm.pendingIntent).toBe("percentile");
          },
        );

        it("an applied chip whose fields fail on a reload loads them again when pressed", async () => {
          await open("metrics");
          await apply(buildMetricFill("percentile", { metric: "cpu" }, { periodMinutes: 10 }));
          onTestFinished(() => {
            getStreamMock.mockReset();
            getStreamMock.mockResolvedValue(STREAM_SCHEMA);
          });
          const before = query().promql;
          getStreamMock.mockRejectedValue(new Error("down"));
          await wrapper.vm.updateStreamFields("cpu").catch(() => undefined);
          await flushPromises();
          expect(wrapper.vm.intentStartRef.needsChoice).toBe(true);
          getStreamMock.mockReset();
          getStreamMock.mockResolvedValue(STREAM_SCHEMA);
          await wrapper.get('[data-test="add-alert-intent-percentile"]').trigger("click");
          await flushPromises();
          expect(wrapper.vm.intentStartRef.needsChoice).toBe(false);
          expect(query().promql).toBe(before);
        });

        it("Build It Myself stays picked", async () => {
          await open();
          await scratch();
          await pickStream("other_logs");
          expect(wrapper.vm.builtByHand).toBe(true);
          expect(wrapper.vm.intentActive).toBeNull();
        });

        it("a query the user wrote over the chip's is left alone", async () => {
          await open();
          await apply(event("percentile", { measure: "field2" }));
          set("query_condition.type", "sql");
          set("query_condition.sql", "SELECT 1");
          await flushPromises();
          await pickStream("other_logs");
          expect(query()).toMatchObject({ type: "sql", sql: "SELECT 1" });
        });
      });

      it("a default count waits for its filter in words, and saves with no red message", async () => {
        await open();
        expect(wrapper.find('[data-test="add-alert-intent-threshold-waits"]').text()).toBe(
          "Pick a field and value in Where first",
        );
        expect((await body()).trigger_condition.threshold).toBe(3);
        expect(wrapper.find('[data-test="add-alert-intent-value-error"]').exists()).toBe(false);
      });

      it("Real-time saves whatever a hidden schedule and measure were left as", async () => {
        await open();
        await apply(event("percentile", { measure: "field2" }));
        await scratch();
        set("trigger_condition.frequency_type", "cron");
        set("trigger_condition.cron", "");
        set("keep_firing_for", -5);
        set("trigger_condition.period", "");
        wrapper.vm.onAlertTypeChange("true");
        await flushPromises();
        const payload = await body();
        expect(payload.trigger_condition).toMatchObject({ frequency_type: "minutes", period: 10 });
        expect(payload.keep_firing_for).toBe(0);
        expect(payload.query_condition.aggregation).toBeNull();
        expect(wrapper.vm.form.state.values.keep_firing_for).toBe(-5);
      });
    });

    it("a filter written after arrival keeps a blank new alert on the sentence view", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      wrapper.vm.form.setFieldValue("stream_type", "logs");
      await flushPromises();
      wrapper.vm.form.setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          { column: "level", operator: "=", value: "error", values: [], ignore_case: false },
        ],
      });
      await flushPromises();
      expect(wrapper.vm.defaultIntent).toBe("countWhere");
      expect(wrapper.find('[data-test="add-alert-intent-sentence"]').exists()).toBe(true);
    });

    it("re-applying a starter keeps it applied throughout, so step 1's sentence never drops the field being typed in", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      const fill = buildEventFill("countWhere", {}, { stream: "app_logs", id: () => "g1" });
      await wrapper.vm.applyIntent({ fill, label: "Count" });
      const again = wrapper.vm.applyIntent({ fill, label: "Count" });
      expect(wrapper.vm.appliedIntent?.fill?.intent).toBe("countWhere");
      await again;
    });

    it("Count events per group keeps the limit typed before the Where and sends it as the group count, not the alert gate", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "payments");
      await flushPromises();
      await wrapper.vm.onIntentPending({ intent: "countWhere" });
      wrapper.vm.form.setFieldValue("trigger_condition.threshold", 5);
      const slots = { field: "status", values: ["failed"], groups: ["payment_gateway"] };
      const fill = buildEventFill("countWhere", slots, { stream: "payments", id: () => "g1" });
      await wrapper.vm.applyIntent({ fill, label: "Count" });
      await flushPromises();
      const values = wrapper.vm.form.state.values;
      expect(values.query_condition.aggregation).toMatchObject({
        multi_alert: true,
        having: { column: "payment_gateway", operator: ">=", value: 5 },
      });
      expect(values.trigger_condition).toMatchObject({ operator: ">=", threshold: 1 });
    });

    it.each([
      ["a new alert", {}, {}, true, true],
      ["a new alert on a phone", {}, {}, false, false],
      ["an edit", { isUpdated: true, modelValue: savedAlert() }, {}, true, false],
      ["a prefilled open", {}, { prefill: "logs" }, true, false],
    ])("stream picker focus on %s", async (_, props, query, lg, focused) => {
      await router.replace({ query });
      breakpoint.lgUp!.value = lg;
      onTestFinished(() => {
        breakpoint.lgUp!.value = true;
      });
      wrapper = mountAlert(props, { attachTo: document.body });
      await flushPromises();
      const picker = document.querySelector('[data-test="add-alert-stream-name-select-dropdown"]');
      expect(!!picker?.contains(document.activeElement)).toBe(focused);
      if (!focused) return;
      expect(wrapper.vm.form.state.values.is_real_time).toBe("false");
      expect(wrapper.vm.form.state.values.stream_type).toBe("logs");
    });
  });

  describe("section 1 stays on screen", () => {
    it("edit opens at the top, with section 1 on screen and locked however the view moves", async () => {
      const rects = vi
        .spyOn(Element.prototype, "getClientRects")
        .mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
      onTestFinished(() => rects.mockRestore());
      wrapper = mountAlert(
        { isUpdated: true, modelValue: savedAlert() },
        { attachTo: document.body },
      );
      const scrollToSection = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;
      await flushPromises();
      expect(scrollToSection).not.toHaveBeenCalled();
      const watch = () => wrapper.find('[data-test="add-alert-section-watch"]');
      expect(watch().exists()).toBe(true);
      expect(watch().find('[data-test="add-alert-watch-locked"]').exists()).toBe(true);
      const trigger = watch().get('[data-test="add-alert-stream-name-select-dropdown-trigger"]');
      expect(trigger.attributes()).toHaveProperty("disabled");
      expect(wrapper.find('[data-test="add-alert-watch-summary"]').exists()).toBe(false);

      wrapper.vm.activeSection = "condition";
      await flushPromises();
      wrapper.vm.activeSection = "watch";
      await flushPromises();
      expect(watch().exists()).toBe(true);
    });

    describe("a saved alert opens as a new one reads", () => {
      const level = { filterType: "condition", column: "field1", operator: "=", value: "error" };
      const tree = (...conditions: any[]) => ({
        version: 2,
        conditions: { filterType: "group", logicalOperator: "AND", conditions },
      });
      const openSaved = async (query: any, over: any = {}) => {
        wrapper = mountAlert(
          {
            isUpdated: true,
            modelValue: savedAlert({
              query_condition: { ...savedAlert().query_condition, ...query },
              ...over,
            }),
            destinations: [{ name: "email" }],
          },
          {
            attachTo: document.body,
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: { ...stubs, QueryConfig: false },
            },
          },
        );
        await flushPromises();
      };
      const pressed = () =>
        wrapper
          .findAll('[data-test^="add-alert-intent-"], [data-test="add-alert-start-from-scratch"]')
          .filter((b: any) => b.attributes("aria-pressed") === "true")
          .map((b: any) => b.attributes("data-test"));
      const filters = () =>
        wrapper.vm.form.state.values.query_condition.conditions.conditions.map((c: any) => [
          c.column,
          c.value,
        ]);

      it("a one-filter count shows Count events filled in, offers no other Alert Type, and saves unchanged", async () => {
        await openSaved({ conditions: tree(level) });
        expect(pressed()).toEqual(["add-alert-intent-countWhere"]);
        expect(wrapper.vm.showsSentence).toBe(true);
        expect(useIntentState(wrapper.vm.form).slots).toMatchObject({
          field: "field1",
          values: ["error"],
        });
        for (const id of ["anyEvent", "unusualVolume"])
          expect(wrapper.find(`[data-test="add-alert-intent-${id}"]`).exists()).toBe(false);
        await wrapper.vm.form.handleSubmit();
        await flushPromises();
        const payload = (alertsService.update_by_alert_id as any).mock.calls[0][1];
        expect(payload.query_condition.conditions.conditions.conditions).toMatchObject([
          { column: "field1", operator: "=", value: "error" },
        ]);
        expect(payload.trigger_condition.threshold).toBe(3);
      });

      it("Build It Myself keeps the saved filter", async () => {
        await openSaved({ conditions: tree(level) });
        await wrapper.find('[data-test="add-alert-start-from-scratch"]').trigger("click");
        await flushPromises();
        expect(pressed()).toEqual(["add-alert-start-from-scratch"]);
        expect(wrapper.vm.showsSentence).toBe(false);
        expect(filters()).toEqual([["field1", "error"]]);
      });

      it("two filters open in the builder with Build It Myself picked", async () => {
        await openSaved({ conditions: tree(level, { ...level, column: "field2", value: "a" }) });
        expect(pressed()).toEqual(["add-alert-start-from-scratch"]);
        expect(wrapper.vm.showsSentence).toBe(false);
        expect(filters()).toHaveLength(2);
      });

      it("a filter added outside the sentence brings the builder back instead of going unsaid", async () => {
        await openSaved({ conditions: tree(level) });
        const now = wrapper.vm.form.state.values.query_condition.conditions;
        wrapper.vm.form.setFieldValue("query_condition.conditions", {
          ...now,
          conditions: [...now.conditions, { ...level, column: "field2", value: "a" }],
        });
        await flushPromises();
        expect(wrapper.vm.showsSentence).toBe(false);
        expect(pressed()).toEqual(["add-alert-start-from-scratch"]);
      });

      const pick = async (slot: string, event: string, value?: unknown) => {
        const select = wrapper
          .findAllComponents(OSelect)
          .find((c: any) => c.vm.$attrs["data-test"] === `add-alert-intent-slot-${slot}`)!;
        select.vm.$emit(event, value);
        await flushPromises();
      };
      const save = async () => {
        await wrapper.vm.form.handleSubmit();
        await flushPromises();
        return (alertsService.update_by_alert_id as any).mock.calls;
      };

      it.each([false, true])(
        "Save waits while the sentence has an empty value (real-time: %s)",
        async (is_real_time) => {
          await openSaved({ conditions: tree(level) }, { is_real_time });
          await pick("field", "update:modelValue", "field2");
          await pick("value", "update:modelValue", []);
          expect(await save()).toHaveLength(0);
        },
      );

      it.each([false, true])(
        "Discard brings the saved starter back, so Save is free again (real-time: %s)",
        async (is_real_time) => {
          await openSaved({ conditions: tree(level) }, { is_real_time });
          const opened = pressed();
          document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
          await pick("value", "update:modelValue", []);
          await pick("value", "close");
          await wrapper.vm.discardChanges();
          await flushPromises();
          expect(pressed()).toEqual(opened);
          expect(useIntentState(wrapper.vm.form).slots).toMatchObject({ values: ["error"] });
          expect(await save()).toHaveLength(1);
        },
      );

      it("Edit JSON holds variables as the server's map, and a refused save puts them back as rows", async () => {
        await openSaved({ conditions: tree() }, { context_attributes: { team: "sre" } });
        wrapper.vm.streams.logs = [{ name: "app_logs" }];
        const json = wrapper.vm.jsonEditorData;
        expect(json.context_attributes).toEqual({ team: "sre" });
        vi.mocked(alertsService.update_by_alert_id).mockRejectedValueOnce({
          response: { status: 400, data: { message: "refused" } },
        });
        await wrapper.vm.saveAlertJson(JSON.stringify(json));
        await flushPromises();
        expect(wrapper.vm.validationErrors).toEqual([]);
        const sent = vi.mocked(alertsService.update_by_alert_id).mock.calls[0][1] as any;
        expect(sent.context_attributes).toEqual({ team: "sre" });
        expect(wrapper.vm.form.state.values.context_attributes).toMatchObject([
          { key: "team", value: "sre" },
        ]);
      });

      it("a saved count of every event still saves", async () => {
        await openSaved({ conditions: tree() });
        expect(pressed()).toEqual(["add-alert-intent-countWhere"]);
        expect(await save()).toHaveLength(1);
      });

      it("emptying the value and picking again keeps the saved limit", async () => {
        const aggregation = {
          function: "count",
          group_by: ["field2"],
          multi_alert: true,
          having: { column: "field2", operator: ">=", value: 50 },
        };
        await openSaved({ conditions: tree(level), aggregation });
        await pick("value", "update:modelValue", []);
        await pick("value", "close");
        await pick("value", "update:modelValue", ["warn"]);
        await pick("value", "close");
        expect(filters()).toEqual([["field1", "warn"]]);
        expect(wrapper.vm.form.state.values.query_condition.aggregation.having).toMatchObject({
          operator: ">=",
          value: 50,
        });
      });

      it("a limit typed while the value is empty is the one that is saved", async () => {
        await openSaved({ conditions: tree(level) });
        wrapper.vm.form.setFieldValue("trigger_condition.threshold", 50);
        await pick("value", "update:modelValue", []);
        await pick("value", "close");
        wrapper.vm.form.setFieldValue("trigger_condition.threshold", 80);
        wrapper.findComponent(AlertIntentStart).vm.$emit("threshold");
        await pick("value", "update:modelValue", ["warn"]);
        await pick("value", "close");
        expect(wrapper.vm.form.state.values.trigger_condition.threshold).toBe(80);
      });

      it("Discard also drops the error of the query it threw away", async () => {
        await openSaved({ conditions: tree(level) });
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        wrapper.vm.form.setFieldValue("description", "changed");
        wrapper.vm.sqlQueryErrorMsg = "Search field not found: bad";
        await wrapper.vm.discardChanges();
        await flushPromises();
        expect(wrapper.vm.sqlQueryErrorMsg).toBe("");
      });

      it("Recent checks judges the saved schedule, counted from a resume", async () => {
        await openSaved({ conditions: tree(level) }, { updated_at: 1_700_000_000 });
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        expect(wrapper.vm.recentChecksSince).toBe(1_700_000_000);
        wrapper.vm.form.setFieldValue("trigger_condition.frequency", 5);
        await wrapper.vm.editHeader.toggleEnabled();
        await flushPromises();
        expect(wrapper.vm.recentChecksExpectedEvery).toBeUndefined();
        await wrapper.vm.editHeader.toggleEnabled();
        await flushPromises();
        expect(wrapper.vm.recentChecksExpectedEvery).toBe(10);
        expect(wrapper.vm.recentChecksSince).toBeGreaterThan(1_700_000_000);
      });

      it("a label inserted into a picked starter's query closes the sentence", async () => {
        await openSaved({ conditions: tree(level) });
        expect(wrapper.vm.showsSentence).toBe(true);
        wrapper.vm.onMetricLabelInsert({ label: "host", value: "a" });
        await flushPromises();
        expect(wrapper.vm.showsSentence).toBe(false);
      });

      const perService = (over: any = {}) => ({
        function: "count",
        group_by: ["field2"],
        multi_alert: true,
        having: { column: "field2", operator: ">=", value: 50 },
        warning_value: 20,
        ...over,
      });
      const event = (intent: any, slots: any) =>
        buildEventFill(intent, slots, { stream: "app_logs", id: () => "g" });
      const applied = async (fill: any) => {
        await wrapper.vm.applyIntent({ fill, label: "x" });
        await flushPromises();
      };

      it("removing the group keeps the limit and the warning on the count", async () => {
        await openSaved({ conditions: tree(level), aggregation: perService() });
        await applied(event("countWhere", { field: "field1", values: ["error"], groups: [] }));
        const [, payload] = (await save())[0];
        expect(payload.query_condition.aggregation).toBeNull();
        expect(payload.trigger_condition).toMatchObject({
          operator: ">=",
          threshold: 50,
          warning_threshold: 20,
        });
      });

      it("adding a group moves the warning level to the group's value", async () => {
        const trigger_condition = {
          ...savedAlert().trigger_condition,
          threshold: 3,
          warning_threshold: 2,
        };
        await openSaved({ conditions: tree(level) }, { trigger_condition });
        await applied(
          event("countWhere", { field: "field1", values: ["error"], groups: ["field2"] }),
        );
        const [, payload] = (await save())[0];
        expect(payload.query_condition.aggregation).toMatchObject({
          having: { operator: ">=", value: 3 },
          warning_value: 2,
        });
        expect(payload.trigger_condition).not.toHaveProperty("warning_threshold");
      });

      it("a look at another starter gives the saved limit back", async () => {
        const trigger_condition = { ...savedAlert().trigger_condition, threshold: 7 };
        await openSaved({ conditions: tree(level) }, { trigger_condition });
        await applied(event("percentile", { measure: "field2" }));
        await applied(event("countWhere", { field: "field1", values: ["error"] }));
        const [, payload] = (await save())[0];
        expect(payload.trigger_condition.threshold).toBe(7);
      });

      it("a saved group list of null saves unchanged", async () => {
        const aggregation = {
          function: "avg",
          group_by: null,
          having: { column: "field2", operator: ">=", value: 5 },
        };
        await openSaved({ conditions: tree(level), aggregation });
        const [, payload] = (await save())[0];
        expect(payload.query_condition.aggregation).toMatchObject(aggregation);
      });

      it("Discard keeps the measure's checks: one alert per group still refuses incidents", async () => {
        await openSaved({ conditions: tree(level), aggregation: perService() });
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        wrapper.vm.form.setFieldValue("description", "changed");
        await flushPromises();
        await wrapper.vm.discardChanges();
        await flushPromises();
        expect(wrapper.vm.form.state.values._meta.aggregationEnabled).toBe(true);
        wrapper.vm.form.setFieldValue("creates_incident", true);
        expect(await save()).toHaveLength(0);
      });

      it("another pick in the sentence keeps the limit and the warning level", async () => {
        const aggregation = {
          function: "p95",
          group_by: [],
          having: { column: "took", operator: ">", value: 50 },
          warning_value: 20,
        };
        await openSaved({ aggregation });
        expect(pressed()).toEqual(["add-alert-intent-percentile"]);
        const slots = { agg: "p99", measure: "took", groups: [] };
        const fill = buildEventFill("percentile", slots, { stream: "app_logs", id: () => "g" });
        await wrapper.vm.applyIntent({ fill, label: "p99" });
        await flushPromises();
        expect(wrapper.vm.form.state.values.query_condition.aggregation).toMatchObject({
          function: "p99",
          having: { operator: ">", value: 50 },
          warning_value: 20,
        });
        expect(wrapper.vm.showsSentence).toBe(true);
      });
    });

    it("saving an untouched edit sends the loaded trigger values", async () => {
      const trigger = {
        period: 10,
        operator: ">=",
        frequency: 10,
        threshold: 3,
        silence: 90,
        frequency_type: "cron",
        cron: "0 0 9 * * 1-5",
        timezone: "Europe/Berlin",
      };
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: savedAlert({ trigger_condition: { ...trigger }, keep_firing_for: 45 }),
        destinations: [{ name: "email" }],
      });
      await flushPromises();
      await wrapper.vm.form.handleSubmit();
      await flushPromises();
      const payload = (alertsService.update_by_alert_id as any).mock.calls[0][1];
      expect(payload.trigger_condition).toMatchObject(trigger);
      expect(payload.keep_firing_for).toBe(45);
    });
  });

  describe("name and folder live in the header", () => {
    // Renaming counts as an edit, so a saved draft would greet the next test.
    afterEach(() => localStorage.clear());

    const withHeader = (props: Record<string, any> = {}) =>
      mountAlert(props, {
        attachTo: document.body,
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: { ...stubs, OPageHeader: false },
        },
      });

    const renameInHeader = async (name: string, key: "Enter" | "blur" = "Enter") => {
      await wrapper.get('[data-test="add-alert-header-title-trigger"]').trigger("click");
      await flushPromises();
      const input = wrapper.get('[data-test="add-alert-header-title-input"]');
      await input.setValue(name);
      if (key === "Enter") await input.trigger("keydown", { key: "Enter" });
      else await input.trigger("blur");
      await flushPromises();
    };

    it("the name is set in the header only, and its error shows once", async () => {
      wrapper = withHeader();
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-details-name-input"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="add-alert-header-title-trigger"]').exists()).toBe(true);
      wrapper.vm.form.setFieldValue("stream_name", "app_logs");
      wrapper.vm.form.setFieldValue("name", "bad#name");
      await wrapper.vm.handleSave();
      await flushPromises();
      const messages = wrapper
        .findAll('[role="alert"]')
        .filter((m: any) => m.text().includes(i18n.global.t("alerts.nameNoSpecialChars")));
      expect(messages).toHaveLength(1);
    });

    it("names a new alert from what it watches until the user renames it, and keeps the typed name as typed", async () => {
      wrapper = withHeader();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "k8s_logs");
      await flushPromises();
      expect(wrapper.vm.formData.name).toBe("log_count");
      await renameInHeader("test#special%alert:chars");
      expect(wrapper.vm.formData.name).toBe("test#special%alert:chars");
      expect(wrapper.get('[data-test="add-alert-header-title-error"]').text()).toBe(
        i18n.global.t("alerts.nameNoSpecialChars"),
      );
      wrapper.vm.form.setFieldValue("stream_name", "other_logs");
      await flushPromises();
      expect(wrapper.vm.formData.name).toBe("test#special%alert:chars");
      await renameInHeader("test_special_alert_chars");
      expect(wrapper.find('[data-test="add-alert-header-title-error"]').exists()).toBe(false);
    });

    it("suggests a name no alert in the folder already has", async () => {
      vi.mocked(alertsService.listByFolderId).mockResolvedValue({
        data: { list: [{ name: "log_count" }] },
      } as any);
      wrapper = withHeader();
      await flushPromises();
      wrapper.vm.form.setFieldValue("stream_name", "k8s_logs");
      await flushPromises();
      expect(wrapper.vm.formData.name).toBe("log_count_2");
    });

    it("saves a name another alert in the folder already has, as the server does", async () => {
      vi.mocked(alertsService.listByFolderId).mockResolvedValue({
        data: { list: [{ name: "cpu_high", folder_name: "default" }] },
      } as any);
      wrapper = withHeader();
      await flushPromises();
      seedValidScheduled(wrapper.vm.form);
      wrapper.vm.form.setFieldValue("name", "cpu_high");
      await flushPromises();
      await wrapper.vm.saveAlert();
      await flushPromises();
      expect(wrapper.vm.nameFieldError).toBeFalsy();
      expect(wrapper.vm.form.state.isValid).toBe(true);
    });

    it("the header renames in place: Enter keeps the step and saves nothing", async () => {
      onTestFinished(() => localStorage.clear());
      wrapper = withHeader();
      await flushPromises();
      const submit = vi.fn((e: Event) => e.preventDefault());
      wrapper.get("form").element.addEventListener("submit", submit);
      const scrollToSection = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;
      await renameInHeader("checkout errors");
      expect(submit).not.toHaveBeenCalled();
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(scrollToSection).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="add-alert-header-title-input"]').exists()).toBe(false);
      expect(wrapper.vm.formData.name).toBe("checkout errors");
    });

    it.each([
      ["create", {}, true],
      ["edit", { isUpdated: true, modelValue: savedAlert() }, false],
    ])(
      "folder is chosen in the header on %s, and read-only on edit; Start another way is for create only",
      async (_, props, pick) => {
        wrapper = withHeader(props);
        await flushPromises();
        expect(wrapper.find('[data-test="add-alert-details-name-row"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="add-alert-header-folder-select"]').exists()).toBe(pick);
        expect(wrapper.find('[data-test="add-alert-header-folder"]').exists()).toBe(!pick);
        expect(wrapper.find('[data-test="add-alert-header-title-trigger"]').exists()).toBe(pick);
        expect(wrapper.find('[data-test="alert-starter-another-way"]').exists()).toBe(pick);
      },
    );
  });

  describe("Save names the issues to fix", () => {
    const submitText = () => wrapper.get('[data-test="add-alert-submit-btn"]').text();
    const failField = (name: string) =>
      wrapper.vm.form.setFieldMeta(name, (meta: object) => ({
        ...meta,
        isDirty: true,
        isBlurred: true,
        errorMap: { onSubmit: "invalid" },
      }));

    it.each([0, 1, 3])("%s issues", async (count) => {
      wrapper = mountAlert();
      await flushPromises();
      ["name", "destinations", "description"].slice(0, count).forEach(failField);
      await flushPromises();
      expect(submitText()).toBe(
        count
          ? i18n.global.t("alerts.form.save.fixIssues", { count }, count)
          : i18n.global.t("alerts.save"),
      );
    });

    it("a composite not yet passed by the server says why beside Save, which saves nothing and goes there", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const scrollToSection = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.scrollToSection = scrollToSection;
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      form.setFieldValue("name", "combined");
      form.setFieldValue("trigger_condition", { silence: 15 });
      form.setFieldValue("composite_condition", { expression: "{id-a} && {id-b}" });
      form.setFieldValue("children", [
        { alert_id: "id-a", name: "errors_high", accessible: true },
        { alert_id: "id-b", name: "latency_high", accessible: true },
      ]);
      await flushPromises();
      wrapper.vm.onCompositeValidation({ valid: false });
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-save-reason"]').exists()).toBe(true);
      const save = wrapper.get('[data-test="add-alert-submit-btn"]');
      expect(save.attributes("disabled")).toBeUndefined();
      await save.trigger("click");
      await flushPromises();
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(scrollToSection).toHaveBeenCalledWith("condition"));
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
    });

    it("an edit with an unknown column reads Fix 1 issue after Save and focuses the error", async () => {
      vi.mocked(searchService.search).mockRejectedValueOnce({
        response: { status: 400, data: { message: "Schema error: No field named servce" } },
      });
      wrapper = mountAlert(
        {
          isUpdated: true,
          modelValue: savedAlert({
            query_condition: {
              ...savedAlert().query_condition,
              type: "sql",
              sql: "SELECT service FROM app_logs",
            },
          }),
        },
        {
          attachTo: document.body,
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: { ...stubs, QueryConfig: false },
          },
        },
      );
      await flushPromises();
      wrapper.vm.form.setFieldValue("query_condition.sql", "SELECT servce FROM app_logs");
      await wrapper.vm.handleSave();
      await vi.waitFor(() => expect(wrapper.vm.sqlQueryErrorMsg).toBeTruthy(), { timeout: 2000 });
      await flushPromises();
      expect(submitText()).toBe(i18n.global.t("alerts.form.save.fixIssues", { count: 1 }, 1));
      const error = document.querySelector('[data-test="add-alert-sql-error"]');
      expect(error?.contains(document.activeElement)).toBe(true);
    });
  });

  // ── Error focus across sections ───────────────────────────────────────────
  // focusOnFirstError skips messages with a null offsetParent, so a slice the
  // current alert type hides is never focused into the void.
  describe("focusOnFirstError (sections)", () => {
    let offsetParent: any;

    beforeEach(() => {
      // jsdom has no layout, so offsetParent is null for EVERYTHING — which would
      // make an already-visible message look hidden and mask which branch runs.
      // Model just the rule this code leans on: display:none has no offsetParent.
      offsetParent = vi
        .spyOn(HTMLElement.prototype, "offsetParent", "get")
        .mockImplementation(function (this: HTMLElement) {
          let node: HTMLElement | null = this;
          while (node) {
            if (node.style?.display === "none") return null;
            node = node.parentElement;
          }
          return document.body;
        });
      // Not implemented in jsdom.
      (Element.prototype as any).scrollIntoView = vi.fn();
    });

    afterEach(() => offsetParent?.mockRestore());

    /** Stand in for the error an OForm* field renders once the schema fails —
     *  the step children are stubbed here, so inject the same shape they emit
     *  (a [role="alert"] message beside its control) into a section's body. */
    const seedFieldError = (section: string, hidden = false): HTMLInputElement => {
      const body = wrapper.find(`[data-test="add-alert-section-${section}"]`).element;
      const field = document.createElement("div");
      if (hidden) field.style.display = "none";
      field.innerHTML = '<span role="alert">At least one destination is required.</span><input />';
      body.appendChild(field);
      return field.querySelector("input") as HTMLInputElement;
    };

    it("a field left invalid counts at once, and the line beside Save names its section and goes to it", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      expect(wrapper.find('[data-test="add-alert-save-reason"]').exists()).toBe(false);
      const input = seedFieldError("notify");
      wrapper.vm.form.setFieldMeta("destinations", (meta: object) => ({
        ...meta,
        isDirty: true,
        isBlurred: true,
        errorMap: { onSubmit: "invalid" },
      }));
      await vi.waitFor(() =>
        expect(wrapper.get('[data-test="add-alert-submit-btn"]').text()).toBe(
          i18n.global.t("alerts.form.save.fixIssues", { count: 1 }, 1),
        ),
      );
      const reason = wrapper.get('[data-test="add-alert-save-reason"]');
      expect(reason.text()).toContain(i18n.global.t("alerts.sections.notify.title"));
      (document.activeElement as HTMLElement | null)?.blur();
      await reason.get('[data-test="add-alert-save-reason-link"]').trigger("click");
      await flushPromises();
      expect(document.activeElement).toBe(input);
    });

    it("a failed anomaly save goes to the first invalid field, whichever section holds it", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      wrapper.vm.anomalyConfig.name = "odd_traffic";
      wrapper.vm.anomalyStep2Ref = { validate: async () => false };
      const input = seedFieldError("watch");

      await wrapper.vm.saveAnomalyDetection();
      await flushPromises();

      expect(document.activeElement).toBe(input);
    });

    it("names the Name field beside Save so the count matches the places named", async () => {
      wrapper = mountAlert();
      await flushPromises();
      wrapper.vm.form.setFieldMeta("name", (meta: object) => ({
        ...meta,
        isDirty: true,
        isBlurred: true,
        errorMap: { onSubmit: "invalid" },
      }));
      await vi.waitFor(() =>
        expect(wrapper.get('[data-test="add-alert-save-reason"]').text()).toContain(
          i18n.global.t("alerts.sections.details.name"),
        ),
      );
    });

    it("focuses an error in any section, since every section is always shown", async () => {
      // Attached: focusOnFirstError reaches for the live document (the real
      // <form> + focus()), which a detached wrapper has no place in.
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      const input = seedFieldError("notify");
      const revealElement = vi.fn();
      wrapper.vm.$refs.sectionScrollRef.revealElement = revealElement;

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(document.activeElement).toBe(input);
      expect(revealElement).toHaveBeenCalledWith(input);
    });

    it("focuses the earliest section's error when several sections have one", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      const later = seedFieldError("notify");
      const earlier = seedFieldError("condition");

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(document.activeElement).toBe(earlier);
      expect(document.activeElement).not.toBe(later);
    });

    it("focuses the field a sentence's message reports on, not the slot ahead of it", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      const body = wrapper.find('[data-test="add-alert-section-watch"]').element;
      const sentence = document.createElement("div");
      sentence.innerHTML =
        '<button aria-haspopup="listbox">severity</button><span data-error-focus><input /></span>' +
        '<div><span role="alert">Enter a threshold</span></div>';
      body.appendChild(sentence);

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(document.activeElement).toBe(sentence.querySelector("input"));
    });

    it("opens the Alert Rules tab when Save runs from Advanced with the only error there", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.formTab = "advanced";
      await flushPromises();
      const input = seedFieldError("notify");
      wrapper.vm.$refs.sectionScrollRef.revealElement = vi.fn();

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(wrapper.vm.formTab).toBe("condition");
      expect(document.activeElement).toBe(input);
    });

    it("skips a stale message in a slice the current mode hides", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      wrapper.vm.form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      const hidden = seedFieldError("condition", true);
      const visible = seedFieldError("notify");

      wrapper.vm.focusOnFirstError();
      await flushPromises();

      expect(document.activeElement).toBe(visible);
      expect(document.activeElement).not.toBe(hidden);
    });
  });

  // ── Pure util regression (independent of the form) ─────────────────────────
  describe("generateWhereClause (V2 conditions)", () => {
    const streamFieldsMap = {
      age: { label: "age", value: "age", type: "Int64" },
      city: { label: "city", value: "city", type: "String" },
    };

    it("builds a simple numeric where clause without quotes", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
        ],
      };
      expect(generateWhereClause(group, streamFieldsMap)).toBe("WHERE age > 30");
    });

    it("quotes string values", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "city",
            operator: "=",
            value: "delhi",
            logicalOperator: "AND",
          },
        ],
      };
      expect(generateWhereClause(group, streamFieldsMap)).toBe("WHERE city = 'delhi'");
    });

    it("returns empty string for an invalid group", () => {
      expect(generateWhereClause(null as any, streamFieldsMap)).toBe("");
    });
  });

  describe("composite alert integration", () => {
    const compositeCondition = {
      expression: "{id-a} && {id-b}",
      warning_counts_as_firing: true,
      stale_child_policy: "use_last_state",
    };

    it("offers Composite and replaces query controls when the capability is available", async () => {
      const previous = store.state.zoConfig.composite_alerts_available;
      try {
        store.state.zoConfig.composite_alerts_available = true;
        wrapper = mountAlert();
        await flushPromises();

        expect(wrapper.vm.alertTypeOptions).toEqual(
          expect.arrayContaining([expect.objectContaining({ value: "composite" })]),
        );
        wrapper.vm.form.setFieldValue("is_real_time", "composite");
        await flushPromises();

        expect(wrapper.findComponent({ name: "CompositeAlertForm" }).exists()).toBe(true);
        expect(wrapper.findComponent({ name: "QueryConfig" }).exists()).toBe(false);
      } finally {
        store.state.zoConfig.composite_alerts_available = previous;
      }
    });

    it("gives no reason on Save while the server has yet to check a saved composite", async () => {
      vi.mocked(alertsService.validateComposite).mockReturnValueOnce(new Promise(() => {}) as any);
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "composite-1",
          alert_type: "composite",
          is_real_time: "composite",
          name: "checkout_degraded",
          enabled: true,
          destinations: ["pager"],
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
          children: [
            { alert_id: "id-a", name: "Errors", accessible: true },
            { alert_id: "id-b", name: "Latency", accessible: true },
          ],
        },
      });
      await flushPromises();
      const save = wrapper.find('[data-test="add-alert-submit-btn"]');

      expect(save.attributes("aria-describedby")).toBeUndefined();
      expect(save.text()).not.toContain(i18n.global.t("alerts.composite.invalidExpression"));
      expect(wrapper.find('[data-test="add-alert-save-reason"]').exists()).toBe(false);
    });

    it.each([true, false])(
      "a Save pressed during the first check goes on when it ends (valid: %s)",
      async (valid) => {
        let answer: (value: any) => void = () => {};
        vi.mocked(alertsService.validateComposite).mockReturnValueOnce(
          new Promise((resolve) => (answer = resolve)) as any,
        );
        wrapper = mountAlert({
          isUpdated: true,
          modelValue: {
            id: "composite-1",
            alert_type: "composite",
            is_real_time: "composite",
            name: "checkout_degraded",
            enabled: true,
            destinations: ["pager"],
            trigger_condition: { silence: 15 },
            composite_condition: compositeCondition,
            children: [
              { alert_id: "id-a", name: "Errors", accessible: true },
              { alert_id: "id-b", name: "Latency", accessible: true },
            ],
          },
        });
        await vi.waitFor(() => expect(alertsService.validateComposite).toHaveBeenCalled());
        await wrapper.vm.saveAlert();
        await flushPromises();
        expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
        expect(wrapper.vm.saveAwaitsCheck).toBe(true);

        answer({ data: { valid, children: [], warnings: [], errors: [] } });
        await vi.waitFor(() => expect(wrapper.vm.saveAwaitsCheck).toBe(false));
        if (valid)
          await vi.waitFor(() => expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(valid ? 1 : 0);
      },
    );

    it("saves an ID-only composite payload without stream, query, threshold, or cadence fields", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      form.setFieldValue("name", "checkout_degraded");
      form.setFieldValue("stream_type", "");
      form.setFieldValue("stream_name", "");
      form.setFieldValue("destinations", ["pager"]);
      form.setFieldValue("trigger_condition", { silence: 15 });
      form.setFieldValue("composite_condition", compositeCondition);
      form.setFieldValue("children", [
        { alert_id: "id-a", name: "Renamed error alert", accessible: true },
        { alert_id: "id-b", name: "Moved latency alert", accessible: true },
      ]);

      await form.handleSubmit();
      await flushPromises();

      const payload = vi.mocked(alertsService.create_by_alert_id).mock.calls.at(-1)?.[1];
      expect(payload).toEqual(
        expect.objectContaining({
          alert_type: "composite",
          name: "checkout_degraded",
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
        }),
      );
      expect(payload).not.toHaveProperty("stream_name");
      expect(payload).not.toHaveProperty("query_condition");
      expect(payload).not.toHaveProperty("period");
      expect(JSON.stringify(payload)).not.toContain("Renamed error alert");
      expect(JSON.stringify(payload)).not.toContain("Moved latency alert");
    });

    it("edit round-trip keeps expression IDs when child names and folders have changed", async () => {
      const modelValue = {
        id: "composite-1",
        alert_type: "composite",
        is_real_time: "composite",
        name: "checkout_degraded",
        enabled: true,
        destinations: ["pager"],
        trigger_condition: { silence: 15 },
        composite_condition: compositeCondition,
        children: [
          {
            alert_id: "id-a",
            name: "New child name",
            folder_id: "moved-folder",
            accessible: true,
          },
          { alert_id: "id-b", name: "High latency", folder_id: "default", accessible: true },
        ],
      };
      const warning =
        "This alert's on-call team will not be paged: On-Call is not included in your license.";
      (alertsService.update_by_alert_id as any).mockResolvedValueOnce({
        data: { code: 200, message: "Alert Updated", warnings: [warning] },
      });
      wrapper = mountAlert({ modelValue, isUpdated: true });
      await flushPromises();

      expect(wrapper.vm.form.state.values.composite_condition.expression).toBe("{id-a} && {id-b}");
      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "warning", message: warning }),
      );

      expect(alertsService.update_by_alert_id).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          id: "composite-1",
          composite_condition: compositeCondition,
        }),
        expect.anything(),
        null,
      );
    });

    // The composite GET names its folder `folderId`; an edit link without ?folder= keeps it.
    it("saves a composite edit to its own folder, keeping key-only context attributes", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "composite-2",
          alert_type: "composite",
          is_real_time: "composite",
          name: "checkout_degraded",
          folderId: "f-ops",
          enabled: true,
          destinations: ["pager"],
          trigger_condition: { silence: 15 },
          composite_condition: compositeCondition,
          children: [
            { alert_id: "id-a", name: "Errors", accessible: true },
            { alert_id: "id-b", name: "Latency", accessible: true },
          ],
        },
      });
      await flushPromises();
      wrapper.vm.form.setFieldValue("context_attributes", [
        { key: "team", value: "" },
        { key: "", value: "orphan" },
        { key: "tier", value: "1" },
      ]);

      await wrapper.vm.form.handleSubmit();
      await flushPromises();

      const [, payload, folder] = (alertsService.update_by_alert_id as any).mock.calls.at(-1);
      expect(folder).toBe("f-ops");
      expect(payload.context_attributes).toEqual({ team: "", tier: "1" });
    });
  });

  // ── Query mode at Save ─────────────────────────────────────────────────────
  // Only the selected mode runs. A Builder alert with no conditions matches
  // every row, so SQL kept in the other tab must not save silently as Builder.
  // These drive the real footer Save button and the real Alert Type toggle.
  describe("query mode at Save", () => {
    const SQL = `SELECT level FROM "default" WHERE level='CRITICAL'`;
    const emptyTree = { filterType: "group", logicalOperator: "AND", groupId: "", conditions: [] };

    const seedEmptyBuilder = (form: any, sql: string) => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.conditions", emptyTree);
      form.setFieldValue("query_condition.sql", sql);
    };

    // Await the handler the footer Save button runs, so each save settles inside
    // its own test. `form.state` read here does not follow the submit (its
    // submissionAttempts stays 0 while the save runs), so polling isSubmitting
    // passed at once and let a slow save leak into the next test.
    const clickSave = async () => {
      expect(wrapper.find('[data-test="add-alert-submit-btn"]').exists()).toBe(true);
      await wrapper.vm.handleSave();
      await flushPromises();
    };

    // Control for the next test: the same form saves once the SQL is gone, so
    // the dialog is the only thing that can hold the save back.
    it("saves an empty Builder alert when no other mode has content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, "");

      await clickSave();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("asks which mode to use instead of saving an empty Builder over stored SQL", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      // The real footer button. The dialog opens once the schema passes.
      await wrapper.find('[data-test="add-alert-submit-btn"]').trigger("click");
      await vi.waitFor(() => expect(wrapper.vm.saveModeDialogOpen).toBe(true), { timeout: 4000 });
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      // ODialog teleports to document.body, outside the wrapper.
      expect(document.querySelector('[data-test="alert-save-mode-dialog"]')).not.toBeNull();
    });

    // Opening the SQL tab fills it from the builder, which is not a query the user wrote.
    const visitSqlTab = async () => {
      const seeded = "SELECT * FROM \"_rundata\" WHERE level = 'error'";
      vi.mocked(alertsService.generate_sql).mockResolvedValue({ data: { sql: seeded } } as any);
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.conditions", {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ filterType: "condition", column: "level", operator: "=", value: "error" }],
      });
      await flushPromises();
      form.setFieldValue("query_condition.type", "sql");
      await vi.waitFor(() => expect(form.state.values.query_condition.sql).toContain("WHERE"));
      return form;
    };

    it("does not ask after only looking at the SQL tab", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = await visitSqlTab();
      expect(wrapper.vm.queryModesWithContent).toContain("sql");

      form.setFieldValue("query_condition.type", "custom");
      await flushPromises();

      expect(wrapper.vm.queryModesWithContent).toEqual(["custom"]);
      expect(wrapper.vm.saveModeChoices).toBeNull();
    });

    it("still asks after the filled-in SQL was edited", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = await visitSqlTab();
      form.setFieldValue(
        "query_condition.sql",
        `${form.state.values.query_condition.sql} AND code = 500`,
      );
      form.setFieldValue("query_condition.type", "custom");
      await flushPromises();

      expect(wrapper.vm.saveModeChoices).toEqual(["custom", "sql"]);
    });

    // Enter in the alert name field calls form.requestSubmit() (OInlineEdit),
    // which goes straight to the form's submit and never through handleSave.
    it("asks which mode to use when the form is submitted with Enter", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await wrapper.find("form").trigger("submit");
      await vi.waitFor(() => expect(wrapper.vm.saveModeDialogOpen).toBe(true), { timeout: 4000 });
      await flushPromises();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(document.querySelector('[data-test="alert-save-mode-dialog"]')).not.toBeNull();
    });

    it("locks the anomaly alert type while anomaly_detection is license-locked", async () => {
      store.state.zoConfig.features = { anomaly_detection: "locked" };
      try {
        wrapper = mountAlert();
        await flushPromises();
        const anomaly = wrapper.vm.alertTypeOptions.find((o: any) => o.value === "anomaly");
        expect(anomaly?.disabled).toBe(true);
        const item = wrapper.find('[data-test="add-alert-type-tab-anomaly"]');
        expect(item.attributes("disabled")).toBeDefined();
        wrapper.vm.onAlertTypeChange("anomaly");
        await flushPromises();
        expect(wrapper.vm.form.state.values.is_real_time).not.toBe("anomaly");
      } finally {
        delete store.state.zoConfig.features;
      }
    });

    it("falls back to Builder and keeps the SQL when Alert Type switches to Realtime", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();

      expect(form.state.values.is_real_time).toBe("true");
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(form.state.values.query_condition.sql).toBe(SQL);
    });

    it("stays on Builder with the SQL kept when Alert Type switches back to Scheduled", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();

      expect(form.state.values.is_real_time).toBe("false");
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(form.state.values.query_condition.sql).toBe(SQL);
    });

    it("keeps the Compare-with-Past windows through a Realtime round trip", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();

      expect(form.state.values.query_condition.multi_time_range).toEqual([{ offSet: "1h" }]);
    });

    // The windows stay in the form; the payload is what keeps them off a Realtime alert.
    it("sends no Compare-with-Past windows when a SQL alert is saved as Realtime", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      await flushPromises();

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      await clickSave();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().is_real_time).toBe(true);
      expect(savedPayload().query_condition.type).toBe("custom");
      expect(savedPayload().query_condition.multi_time_range).toEqual([]);
    });

    const builderTree = {
      ...emptyTree,
      conditions: [
        {
          filterType: "condition",
          column: "field1",
          operator: "=",
          value: "x",
          logicalOperator: "AND",
        },
      ],
    };

    const dialogEl = (name: string) =>
      document.querySelector<HTMLElement>(`[data-test="alert-save-mode-${name}"]`);

    const dialogButton = (which: "primary" | "secondary") =>
      document.querySelector<HTMLElement>(
        `[data-test="alert-save-mode-dialog"] [data-test="o-dialog-${which}-btn"]`,
      );

    // Primary awaits the handler the dialog's Save runs (see clickSave); Cancel
    // only closes the dialog.
    const clickDialog = async (which: "primary" | "secondary") => {
      expect(dialogButton(which)).not.toBeNull();
      if (which === "primary") await wrapper.vm.saveWithPickedMode();
      else dialogButton(which)!.click();
      await flushPromises();
    };

    const savedPayload = () => (alertsService.create_by_alert_id as any).mock.calls[0][1];

    const noteText = () =>
      dialogEl("dialog")?.querySelector('[data-test="alert-save-mode-note"]')?.textContent?.trim();

    it("saves with SQL mode from the dialog when Builder is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      let tabAtSave: unknown;
      (alertsService.create_by_alert_id as any).mockImplementationOnce(() => {
        tabAtSave = form.state.values._meta.tab;
        return Promise.resolve({ data: { code: 200, message: "Alert saved" } });
      });

      await clickSave();
      expect(dialogEl("dialog")?.textContent).toContain("Choose Query Mode");
      expect(dialogEl("lead")?.textContent?.trim()).toBe(
        "Filters is selected but empty. SQL is set up.",
      );
      expect(dialogEl("dialog")?.textContent).not.toContain("-line query");
      // The dialog opens on the mode selected in the form; only a click changes it.
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
      expect(dialogButton("primary")?.textContent).toContain("Save with Filters Mode");
      expect(dialogEl("warning")?.textContent).toContain("No filters, so every row in");
      expect(noteText()).toBe("Only Filters mode runs. SQL mode is not used.");

      dialogEl("option-sql")!.click();
      await flushPromises();
      expect(dialogButton("primary")?.textContent).toContain("Save with SQL Mode");
      // SQL holds a query, so the picked mode needs no warning.
      expect(dialogEl("warning")).toBeNull();
      expect(noteText()).toBe("Only SQL mode runs.");

      // The real dialog button, waiting for the save it starts.
      dialogButton("primary")!.click();
      await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalled(), {
        timeout: 4000,
      });
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("sql");
      expect(tabAtSave).toBe("sql");
      expect(dialogEl("dialog")).toBeNull();
    });

    it("saves as Builder when the dialog is saved without changing the pick", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
    });

    it("opens with SQL picked when SQL is selected and Builder also has a condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("dialog")?.textContent).toContain("Filters and SQL are both set up.");
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");
    });

    it("saves as Builder when Builder is picked in the dialog", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();
      expect(noteText()).toBe("Only SQL mode runs. Filters mode is not used.");
      dialogEl("option-custom")!.click();
      await flushPromises();
      expect(noteText()).toBe("Only Filters mode runs. SQL mode is not used.");
      expect(dialogEl("dialog")?.textContent).not.toContain("filter condition");
      expect(dialogButton("primary")?.textContent).toContain("Save with Filters Mode");

      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
    });

    // SQL selected with a query, plus a Builder condition: the dialog asks.
    const seedSqlAndBuilder = (form: any) => {
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
    };

    it("does not ask again after the user retries a save that failed with their pick", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedSqlAndBuilder(wrapper.vm.form);
      (alertsService.create_by_alert_id as any).mockRejectedValueOnce(new Error("save failed"));

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(2);
      expect((alertsService.create_by_alert_id as any).mock.calls[1][1].query_condition.type).toBe(
        "custom",
      );
    });

    // The schema runs first: a form with field errors shows them, not the dialog.
    it("counts the field errors on Save, with no toast and no dialog", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("trigger_condition.silence", "");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(wrapper.vm.issueCount).toBeGreaterThan(0);
      expect(toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: i18n.global.t("alerts.messages.fixHighlightedFields") }),
      );
    });

    // "avg of took >= 500" over every row is a working Builder alert.
    it("counts a Builder aggregation with no filters as content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "took", operator: ">=", value: 500 },
      });
      wrapper.vm.isAggregationEnabled = true;

      await clickSave();

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("dialog")?.textContent).toContain("Filters and SQL are both set up.");
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    // The warning and the lead line judge "empty" the same way.
    it("does not warn about filters when the picked Builder has an Alert if aggregation", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.aggregation", {
        function: "min",
        group_by: [],
        having: { column: "_timestamp", operator: ">=", value: 3 },
      });
      wrapper.vm.isAggregationEnabled = true;

      await clickSave();

      expect(dialogEl("lead")?.textContent?.trim()).toBe("Filters and SQL are both set up.");
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
      expect(dialogEl("warning")).toBeNull();
    });

    it("warns that no query is written when the picked SQL holds only the starter query", async () => {
      wrapper = mountAlert();
      await flushPromises();
      vi.mocked(alertsService.generate_sql).mockRejectedValueOnce(new Error("no builder SQL"));
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", 'SELECT * FROM "_rundata"');
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(dialogEl("lead")?.textContent?.trim()).toBe(
        "SQL is selected but empty. Filters is set up.",
      );
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");
      expect(dialogEl("warning")?.textContent?.trim()).toBe("No query written yet");
    });

    // The Compare-with-Past windows are SQL-only; the backend still runs them
    // for a Builder alert, and the UI cannot show them off the SQL tab.
    it("sends no Compare-with-Past windows when Builder is picked in the dialog", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(savedPayload().query_condition.type).toBe("custom");
      expect(savedPayload().query_condition.multi_time_range).toEqual([]);
    });

    it("leaves no Compare-with-Past row anywhere once the windows are cleared by switching to Builder", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedSqlAndBuilder(form);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      await flushPromises();
      expect(wrapper.html()).toContain("compare-with-past-stub");

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");
      await flushPromises();

      expect(form.state.values.query_condition.type).toBe("custom");
      expect(wrapper.html()).not.toContain("compare-with-past-stub");
    });

    it("keeps the Compare-with-Past windows in the form when a Builder save fails", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedSqlAndBuilder(form);
      form.setFieldValue("query_condition.multi_time_range", [{ offSet: "1h" }]);
      (alertsService.create_by_alert_id as any).mockRejectedValueOnce(new Error("save failed"));

      await clickSave();
      dialogEl("option-custom")!.click();
      await flushPromises();
      await clickDialog("primary");

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      expect(form.state.values.query_condition.multi_time_range).toEqual([{ offSet: "1h" }]);
    });

    it("lists all three modes when Builder, SQL and PromQL all have content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("stream_type", "metrics");
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "up");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();

      expect(dialogEl("option-custom")).not.toBeNull();
      expect(dialogEl("option-sql")).not.toBeNull();
      expect(dialogEl("option-promql")).not.toBeNull();
      expect(dialogEl("dialog")?.textContent).toContain("Filters, SQL and PromQL are all set up.");
      expect(noteText()).toBe("Only PromQL mode runs. Filters and SQL modes are not used.");
    });

    // The reported alert, as the GET returns it: Builder with no conditions
    // over the SQL that was meant to run.
    it("asks on Save when a loaded Builder alert has no conditions but stores SQL", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_alert",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: {
            type: "custom",
            conditions: { version: 2, conditions: { ...emptyTree, groupId: "g" } },
            sql: SQL,
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });
      await flushPromises();

      await clickSave();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    // A SQL alert saved through the dialog keeps its Builder filters, so without
    // the stored type as the confirmed mode every later edit would ask again.
    const mountSavedSqlAlert = () =>
      mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_sql_alert",
          description: "",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: {
            type: "sql",
            conditions: { version: 2, conditions: { ...builderTree, groupId: "g" } },
            sql: SQL,
          },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });

    it("saves an edit without asking when the stored mode is unchanged", async () => {
      wrapper = mountSavedSqlAlert();
      await flushPromises();

      await clickSave();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(alertsService.update_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("asks on an edit that switches away from the stored mode", async () => {
      wrapper = mountSavedSqlAlert();
      await flushPromises();
      wrapper.vm.form.setFieldValue("query_condition.type", "custom");

      await clickSave();

      expect(alertsService.update_by_alert_id).not.toHaveBeenCalled();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");
    });

    it("says no query is written when the picked SQL mode is empty", async () => {
      wrapper = mountAlert();
      await flushPromises();
      vi.mocked(alertsService.generate_sql).mockRejectedValueOnce(new Error("no builder SQL"));
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      form.setFieldValue("query_condition.sql", "");
      form.setFieldValue("query_condition.conditions", builderTree);

      await clickSave();
      expect(dialogEl("option-sql")?.getAttribute("data-state")).toBe("on");

      expect(dialogEl("dialog")?.textContent).toContain("No query written yet");
    });

    it("warns that every row counts when Builder is picked with no filters", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      expect(dialogEl("option-custom")?.getAttribute("data-state")).toBe("on");

      expect(dialogEl("dialog")?.textContent).toContain("No filters, so every row in");
    });

    // The dialog content stays mounted through its exit animation, so a quick
    // second click can land on Save after the first save is done. jsdom drops
    // the content at once, so the second click calls the button's handler.
    it("saves once when the dialog Save is clicked twice quickly", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, SQL);

      await clickSave();
      await clickDialog("primary");
      await wrapper.vm.saveWithPickedMode();
      await flushPromises();

      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
      // The saved form is reset, so a second submit would fail with this toast.
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("saves a SQL alert without asking when only SQL has content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("query_condition.type", "sql");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("saves nothing and changes nothing when the dialog is cancelled", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);

      await clickSave();
      await clickDialog("secondary");

      expect(alertsService.create_by_alert_id).not.toHaveBeenCalled();
      expect(form.state.values.query_condition.type).toBe("custom");
      expect(dialogEl("dialog")).toBeNull();
    });

    it("does not ask when the SQL tab holds only the starter query", async () => {
      wrapper = mountAlert();
      await flushPromises();
      seedEmptyBuilder(wrapper.vm.form, `SELECT * FROM "_rundata"`);

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("does not count the default metrics aggregation as Builder content", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, "");
      form.setFieldValue("stream_type", "metrics");
      form.setFieldValue("query_condition.aggregation", {
        function: "avg",
        group_by: [],
        having: { column: "value", operator: ">=", value: 1 },
      });
      form.setFieldValue("query_condition.type", "promql");
      form.setFieldValue("query_condition.promql", "up");
      form.setFieldValue("query_condition.promql_condition", { operator: ">=", value: 1 });

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a Realtime alert that keeps SQL text", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      seedEmptyBuilder(form, SQL);
      form.setFieldValue("is_real_time", "true");

      await clickSave();

      expect(dialogEl("dialog")).toBeNull();
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });

    // Anomaly and composite alerts have no query mode, so leftover query text never asks.
    it("does not ask for an anomaly alert that keeps SQL and a Builder condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "anomaly");
      await flushPromises();
      form.setFieldValue("name", "anom_alert");
      form.setFieldValue("stream_type", "logs");
      form.setFieldValue("stream_name", "_rundata");
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);
      await flushPromises();
      wrapper.vm.anomalyConfig.alert_enabled = false;
      wrapper.vm.anomalyConfig.query_mode = "filters";

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(anomalyDetectionService.create).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a composite alert that keeps SQL and a Builder condition", async () => {
      wrapper = mountAlert();
      await flushPromises();
      const form = wrapper.vm.form;
      form.setFieldValue("is_real_time", "composite");
      form.setFieldValue("name", "checkout_degraded");
      form.setFieldValue("stream_type", "");
      form.setFieldValue("stream_name", "");
      form.setFieldValue("destinations", ["pager"]);
      form.setFieldValue("trigger_condition", { silence: 15 });
      form.setFieldValue("composite_condition", {
        expression: "{id-a} && {id-b}",
        warning_counts_as_firing: true,
        stale_child_policy: "use_last_state",
      });
      form.setFieldValue("children", [
        { alert_id: "id-a", name: "Error alert", accessible: true },
        { alert_id: "id-b", name: "Latency alert", accessible: true },
      ]);
      form.setFieldValue("query_condition.sql", SQL);
      form.setFieldValue("query_condition.conditions", builderTree);

      await wrapper.vm.handleSave();
      await flushPromises();

      expect(wrapper.vm.saveModeDialogOpen).toBe(false);
      expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
    });
  });

  // The stream-name field follows the FROM table of the SQL query, debounced
  // 600 ms in useAlertForm. The clock is fake from before mount: a debounce
  // timer started on real time would swallow later calls, and the no-change
  // assertion would then pass without the sync ever running.
  describe("SQL → stream-name sync", () => {
    const fromTable = (sql: string) => ({
      ast: { from: [{ table: /FROM "([^"]+)"/i.exec(sql)?.[1] }] },
    });
    // Runs pending promises and any debounced sync (flushPromises would wait
    // on the fake clock).
    const settle = () => vi.advanceTimersByTimeAsync(700);

    beforeEach(() => {
      vi.useFakeTimers();
      sqlParseMock.mockImplementation(fromTable);
    });
    afterEach(() => {
      vi.useRealTimers();
      sqlParseMock.mockReset();
      getStreamMock.mockReset();
      getStreamMock.mockResolvedValue(STREAM_SCHEMA);
    });

    it("follows the FROM table again after a stream that does not exist", async () => {
      wrapper = mountAlert();
      await settle();
      const form = wrapper.vm.form;
      seedValidScheduled(form);
      form.setFieldValue("query_condition.type", "sql");
      getStreamMock.mockImplementation((name: string) =>
        name === "missing_stream"
          ? Promise.reject(new Error("Stream not found"))
          : Promise.resolve(STREAM_SCHEMA),
      );

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "missing_stream"');
      await settle();
      expect(form.state.values.stream_name).toBe("missing_stream");

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "other_stream"');
      await settle();
      expect(form.state.values.stream_name).toBe("other_stream");
    });

    it("keeps the saved stream when an edit changes the FROM table", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          name: "existing_sql_alert",
          description: "",
          stream_type: "logs",
          stream_name: "default",
          is_real_time: false,
          query_condition: { type: "sql", sql: 'SELECT count(*) FROM "default"' },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            cron: "",
            threshold: 5,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["email"],
        },
        destinations: [{ name: "email" }],
      });
      await settle();
      const form = wrapper.vm.form;

      form.setFieldValue("query_condition.sql", 'SELECT count(*) FROM "other_stream"');
      await settle();

      expect(form.state.values.stream_name).toBe("default");
    });
  });

  describe("Show SQL line", () => {
    const mountReady = async () => {
      wrapper = mountAlert(
        { isUpdated: true, modelValue: savedAlert(), destinations: [{ name: "email" }] },
        { attachTo: document.body },
      );
      await flushPromises();
    };
    const find = (id: string) => document.body.querySelector(`[data-test="${id}"]`);

    it("starts collapsed", async () => {
      await mountReady();
      expect(find("add-alert-show-sql-toggle")).not.toBeNull();
      expect(find("add-alert-sql-preview")).toBeNull();
      expect(find("add-alert-sql-preview-empty")).toBeNull();
    });

    it("shows on a new alert's Count events sentence too, once a stream is picked", async () => {
      wrapper = mountAlert({}, { attachTo: document.body });
      await flushPromises();
      expect(find("add-alert-show-sql-toggle")).toBeNull();
      wrapper.vm.form.setFieldValue("stream_name", "payments");
      await flushPromises();
      expect(wrapper.vm.showsSentence).toBe(true);
      expect(find("add-alert-show-sql-toggle")).not.toBeNull();
    });

    it("shows the query read-only once opened", async () => {
      await mountReady();
      wrapper.vm.previewQuery = "SELECT COUNT(*) FROM payments";
      (find("add-alert-show-sql-toggle") as HTMLElement).click();
      await flushPromises();
      expect(find("add-alert-sql-preview")?.textContent).toContain("SELECT COUNT(*) FROM payments");
    });

    it("Edit As SQL switches the query to SQL mode", async () => {
      await mountReady();
      wrapper.vm.previewQuery = "SELECT 1 FROM payments";
      (find("add-alert-show-sql-toggle") as HTMLElement).click();
      await flushPromises();
      (find("add-alert-sql-preview-edit") as HTMLElement).click();
      await flushPromises();
      expect(wrapper.vm.form.state.values.query_condition.type).toBe("sql");
    });

    it.each([
      ["the default Count events", false],
      ["a picked Count events", true],
    ])(
      "Edit As SQL hands %s over to Build It Myself, and Filters keeps its filter in the builder",
      async (_c, pickedFirst) => {
        wrapper = mountAlert({}, { attachTo: document.body });
        await flushPromises();
        wrapper.vm.form.setFieldValue("stream_name", "payments");
        await flushPromises();
        if (pickedFirst) {
          const slots = { field: "level", values: ["error"] };
          Object.assign(useIntentState(wrapper.vm.form).slots, slots);
          const fill = buildEventFill("countWhere", slots, { stream: "payments", id: () => "g1" });
          await wrapper.vm.applyIntent({ fill, label: "Count" });
          await flushPromises();
        }
        const pressed = (id: string) => find(id)?.getAttribute("aria-pressed");
        expect(pressed("add-alert-intent-countWhere")).toBe("true");

        wrapper.vm.editAsSql();
        await flushPromises();
        expect(pressed("add-alert-intent-countWhere")).toBe("false");
        expect(pressed("add-alert-start-from-scratch")).toBe("true");

        wrapper.vm.updateTab("custom");
        await flushPromises();
        expect(wrapper.vm.showsSentence).toBe(false);
        expect(pressed("add-alert-start-from-scratch")).toBe("true");
        const filters = wrapper.vm.form.state.values.query_condition.conditions.conditions;
        expect(filters.map((c: any) => [c.column, c.value])).toEqual(
          pickedFirst ? [["level", "error"]] : [],
        );
      },
    );

    it("hints instead of showing SQL when the builder is not ready", async () => {
      await mountReady();
      wrapper.vm.previewQuery = "";
      (find("add-alert-show-sql-toggle") as HTMLElement).click();
      await flushPromises();
      expect(find("add-alert-sql-preview-empty")).not.toBeNull();
      expect(find("add-alert-sql-preview-edit")).toBeNull();
    });

    it("is hidden in SQL mode", async () => {
      await mountReady();
      wrapper.vm.form.setFieldValue("query_condition.type", "sql");
      await flushPromises();
      expect(find("add-alert-show-sql-toggle")).toBeNull();
    });
  });

  describe("AutoResolve under Advanced settings", () => {
    const zoConfig = store.state.zoConfig;
    const isEnterprise = config.isEnterprise;
    const SECTION = '[data-test="alert-form-autoresolve"]';
    const SAVE_FIRST = '[data-test="alert-form-autoresolve-save-first"]';
    const attached = autoresolveSaved({
      triggers: [autoresolveSavedTrigger({ alert_id: "a1", alert_name: "saved_alert" })],
    });

    beforeEach(() => {
      config.isEnterprise = "true";
      store.state.zoConfig = { ...zoConfig, autoresolve_enabled: true };
      vi.spyOn(autoresolveService, "getSummary").mockResolvedValue(
        axiosReply(autoresolveSummary()),
      );
      vi.spyOn(autoresolveService, "listRuns").mockResolvedValue(
        axiosReply({ runs: [], total: 0 }),
      );
      vi.spyOn(autoresolveService, "listSaved").mockImplementation(async (_org, filter) =>
        axiosReply({ autoresolve: filter?.alertId === "a1" ? [attached] : [] }),
      );
    });
    afterEach(() => {
      config.isEnterprise = isEnterprise;
      store.state.zoConfig = zoConfig;
      queryClient.clear();
      vi.restoreAllMocks();
    });

    it("asks a new alert to be saved first, and leaves when its type becomes real-time", async () => {
      wrapper = mountAlert();
      await flushPromises();
      expect(wrapper.find('[data-tab-pane="advanced"]').find(SAVE_FIRST).exists()).toBe(true);

      await wrapper.find('[data-test="add-alert-type-tab-true"]').trigger("click");
      await flushPromises();
      expect(wrapper.find(SECTION).exists()).toBe(false);

      await wrapper.find('[data-test="add-alert-type-tab-false"]').trigger("click");
      await flushPromises();
      expect(wrapper.find(SAVE_FIRST).exists()).toBe(true);
    });

    it("lists the AutoResolves of the saved alert being edited", async () => {
      wrapper = mountAlert({
        isUpdated: true,
        modelValue: {
          id: "a1",
          name: "saved_alert",
          stream_type: "logs",
          stream_name: "_rundata",
          is_real_time: false,
          creates_incident: true,
          query_condition: { type: "custom", conditions: [], sql: "", promql: "" },
          trigger_condition: {
            period: 10,
            operator: ">=",
            frequency: 10,
            threshold: 3,
            silence: 10,
            frequency_type: "minutes",
            timezone: "UTC",
          },
          destinations: ["dest1"],
        },
      });
      await flushPromises();

      const section = wrapper.find('[data-tab-pane="advanced"]').find(SECTION);
      expect(section.find(SAVE_FIRST).exists()).toBe(false);
      const row = section.find('[data-test="alert-autoresolve-row-s1"]');
      expect(row.find('[data-test="alert-autoresolve-row-name"]').text()).toBe(
        "Restart payments pods",
      );
      expect(row.find('[data-test="alert-autoresolve-row-starts"]').text()).toContain(
        "Starts after the incident analysis",
      );
    });

    describe("picked in Destinations", () => {
      const scale = autoresolveSaved({ id: "s-scale", name: "Scale checkout workers" });
      // AlertSettings is stubbed here; the picks it is handed are what its Destinations field drives.
      const picks = () =>
        wrapper.findComponent({ name: "AlertSettings" }).props("autoResolvePicks");

      beforeEach(() => {
        vi.spyOn(autoresolveService, "listSaved").mockImplementation(async (_org, filter) =>
          axiosReply({ autoresolve: filter?.alertId ? [] : [scale] }),
        );
        vi.spyOn(autoresolveService, "addSavedTrigger").mockResolvedValue(axiosReply(scale));
      });

      it("saves a new alert whose only target is an AutoResolve, then links it before leaving", async () => {
        vi.mocked(alertsService.create_by_alert_id).mockResolvedValueOnce({
          data: { code: 200, message: "Alert saved", id: "a-new" },
        } as any);
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        seedValidScheduled(form);
        form.setFieldValue("destinations", []);
        expect(picks().options).toEqual([
          { label: "Scale checkout workers", value: "s-scale", detail: scale.goal },
        ]);
        picks().pick(["s-scale"]);
        await flushPromises();

        await form.handleSubmit();
        await flushPromises();

        expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1);
        expect(vi.mocked(autoresolveService.addSavedTrigger).mock.calls).toEqual([
          ["default", "s-scale", { alert_id: "a-new", kind: "alert" }],
        ]);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "success",
            message: i18n.global.t("alerts.messages.alertSaved"),
          }),
        );
        expect(wrapper.emitted("update:list")).toBeTruthy();
      });

      it("names a picked AutoResolve in the summary of what the alert sends to", async () => {
        wrapper = mountAlert();
        await flushPromises();
        wrapper.vm.form.setFieldValue("destinations", []);
        expect(wrapper.vm.saveDefaults.targets).toBeNull();

        picks().pick(["s-scale"]);
        await flushPromises();

        expect(wrapper.vm.saveDefaults.targets).toBe("Scale checkout workers");
      });

      it("a JSON save links the picked AutoResolve and does not say the alert notifies nobody", async () => {
        vi.mocked(alertsService.create_by_alert_id).mockResolvedValueOnce({
          data: { code: 200, message: "Alert saved", id: "a-new" },
        } as any);
        wrapper = mountAlert();
        await flushPromises();
        seedValidScheduled(wrapper.vm.form);
        picks().pick(["s-scale"]);
        await flushPromises();
        wrapper.vm.streams.logs = [{ name: "_rundata" }];

        await wrapper.vm.saveAlertJson(
          JSON.stringify({ ...wrapper.vm.jsonEditorData, destinations: [] }),
        );
        await flushPromises();

        expect(wrapper.vm.validationErrors).toEqual([]);
        expect(vi.mocked(autoresolveService.addSavedTrigger).mock.calls).toEqual([
          ["default", "s-scale", { alert_id: "a-new", kind: "alert" }],
        ]);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "success",
            message: i18n.global.t("toastMessages.alerts.alertSavedSuccessfully"),
          }),
        );
      });

      describe("on a saved alert holding two", () => {
        const link = (id: string) =>
          autoresolveSavedTrigger({ id, alert_id: "a1", alert_name: "saved_alert" });
        const both = [
          autoresolveSaved({ triggers: [link("t-restart")] }),
          { ...scale, triggers: [link("t-scale")] },
        ];
        const loadSaved = async () => {
          vi.spyOn(autoresolveService, "listSaved").mockResolvedValue(
            axiosReply({ autoresolve: both }),
          );
          vi.spyOn(autoresolveService, "removeSavedTrigger").mockResolvedValue(axiosReply(both[1]));
          wrapper = mountAlert({
            isUpdated: true,
            modelValue: {
              id: "a1",
              name: "saved_alert",
              stream_type: "logs",
              stream_name: "_rundata",
              is_real_time: false,
              query_condition: { type: "custom", conditions: [], sql: "", promql: "" },
              trigger_condition: {
                period: 10,
                operator: ">=",
                frequency: 10,
                threshold: 3,
                silence: 10,
                frequency_type: "minutes",
                timezone: "UTC",
              },
              destinations: ["dest1"],
              description: "",
            },
          });
          await flushPromises();
          expect(picks().selected).toEqual(["s1", "s-scale"]);
        };
        const mountSaved = async () => {
          await loadSaved();
          seedValidScheduled(wrapper.vm.form);
          wrapper.vm.form.setFieldValue("creates_incident", true);
          await flushPromises();
          picks().pick(["s1"]);
          await flushPromises();
        };

        it("counts a dropped pick as one unsaved change that trips the leave guard", async () => {
          await loadSaved();
          document.dispatchEvent(new Event("pointerdown"));
          expect(wrapper.vm.unsavedChanges).toEqual([]);
          expect(wrapper.vm.alertDraft.hasUnsavedChanges()).toBe(false);

          picks().pick(["s1"]);
          await flushPromises();

          expect(wrapper.vm.unsavedChanges).toEqual([
            {
              path: "autoresolves",
              before: ["Restart payments pods", "Scale checkout workers"],
              after: ["Restart payments pods"],
            },
          ]);
          expect(wrapper.find('[data-test="add-alert-unsaved-count"]').text()).toBe(
            "1 unsaved change",
          );
          expect(wrapper.vm.alertDraft.hasUnsavedChanges()).toBe(true);

          await wrapper.find('[data-test="add-alert-cancel-btn"]').trigger("click");
          await flushPromises();
          expect(wrapper.vm.alertDraft.state.leaveOpen).toBe(true);
          expect(wrapper.emitted("cancel:hideform")).toBeFalsy();
        });

        it("Discard puts the linked AutoResolves back", async () => {
          await loadSaved();
          document.dispatchEvent(new Event("pointerdown"));
          picks().pick(["s1"]);
          await flushPromises();

          await wrapper.vm.discardChanges();
          await flushPromises();

          expect(picks().selected).toEqual(["s1", "s-scale"]);
          expect(wrapper.vm.unsavedChanges).toEqual([]);
          expect(wrapper.vm.alertDraft.hasUnsavedChanges()).toBe(false);
        });

        it("unlinks the dropped one before the update, so turning on incidents can save", async () => {
          vi.mocked(alertsService.update_by_alert_id).mockResolvedValueOnce({
            data: { code: 200, message: "Alert updated" },
          } as any);
          await mountSaved();

          await wrapper.vm.form.handleSubmit();
          await flushPromises();

          expect(vi.mocked(autoresolveService.removeSavedTrigger).mock.calls).toEqual([
            ["default", "s-scale", "t-scale"],
          ]);
          expect(
            vi.mocked(autoresolveService.removeSavedTrigger).mock.invocationCallOrder[0],
          ).toBeLessThan(vi.mocked(alertsService.update_by_alert_id).mock.invocationCallOrder[0]);
          expect(autoresolveService.addSavedTrigger).not.toHaveBeenCalled();
          expect(wrapper.emitted("update:list")).toBeTruthy();
        });

        it("changes no link when the update of an alert opening no incidents is refused", async () => {
          vi.mocked(alertsService.update_by_alert_id).mockRejectedValueOnce({
            response: { status: 400, data: { message: "Refused." } },
          });
          await loadSaved();
          seedValidScheduled(wrapper.vm.form);
          picks().pick(["s1"]);
          await flushPromises();

          await wrapper.vm.form.handleSubmit();
          await flushPromises();

          expect(autoresolveService.removeSavedTrigger).not.toHaveBeenCalled();
          expect(autoresolveService.addSavedTrigger).not.toHaveBeenCalled();
          expect(wrapper.emitted("update:list")).toBeFalsy();
          expect(picks().changed).toBe(true);
        });
      });

      it("keeps a refused link from passing silently: the alert saves and the toast names it", async () => {
        vi.mocked(alertsService.create_by_alert_id).mockResolvedValueOnce({
          data: { code: 200, message: "Alert saved", id: "a-new" },
        } as any);
        vi.mocked(autoresolveService.addSavedTrigger).mockRejectedValue(
          autoresolveRefusal(403, "You cannot update this alert."),
        );
        wrapper = mountAlert();
        await flushPromises();
        const form = wrapper.vm.form;
        seedValidScheduled(form);
        picks().pick(["s-scale"]);
        await flushPromises();

        await form.handleSubmit();
        await flushPromises();

        expect(wrapper.emitted("update:list")).toBeTruthy();
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "error",
            title: "Scale checkout workers was not attached to this alert",
            message: "You cannot update this alert.",
          }),
        );
      });
    });
  });
});
